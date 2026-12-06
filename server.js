const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'Public')));
app.use(express.static(path.join(__dirname, 'public')));

const uploadDir = path.join(__dirname, 'uploads');
const outputDir = path.join(__dirname, 'outputs');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

app.use('/outputs', express.static(outputDir));

const upload = multer({ dest: uploadDir });
const jobs = {};

// ហៅ Gemini API ដោយផ្ទាល់តាម REST (ស្គាល់ទាំងឃី AQ.Ab8RN... និង AIzaSy...)
async function callGeminiUniversal(keys, prompt, audioBase64 = null, mimeType = 'audio/mp3') {
  const models = ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash'];
  let lastError = null;

  for (let k = 0; k < keys.length; k++) {
    const apiKey = String(keys[k]).replace(/^,+|,+$/g, '').trim();
    if (!apiKey || apiKey.length < 15) continue;

    for (const modelName of models) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent`;
        const parts = [{ text: prompt }];
        if (audioBase64) {
          parts.push({ inline_data: { mime_type: mimeType, data: audioBase64 } });
        }

        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey
          },
          body: JSON.stringify({ contents: [{ parts }] })
        });

        const data = await response.json();
        if (!response.ok) {
          throw new Error(data?.error?.message || `HTTP ${response.status}`);
        }

        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text && text.trim()) return text.trim();
      } catch (err) {
        lastError = err;
        console.log(`Key #${k + 1} (${modelName}) error:`, err?.message || err);
      }
    }
  }
  throw new Error(lastError?.message || 'គ្មាន API Key ត្រឹមត្រូវ សូមពិនិត្យម្តងទៀត');
}

// បង្កើតសំឡេងខ្មែរធម្មជាតិ (ស្រីមុំ ឬ ពិសិដ្ឋ) ជាមួយប្រព័ន្ធបម្រុងការពារ Error
async function generateKhmerTTS(text, voiceGender, outAudioPath) {
  const voiceName = voiceGender === 'male' ? 'km-KH-PisethNeural' : 'km-KH-SreymomNeural';
  const cleanText = (text || 'សួស្តី').replace(/[*#_~`\[\]()]/g, ' ').replace(/\s+/g, ' ').trim();

  try {
    const tts = new MsEdgeTTS();
    await tts.setMetadata(voiceName, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(cleanText);

    await new Promise((resolve, reject) => {
      const writeStream = fs.createWriteStream(outAudioPath);
      audioStream.pipe(writeStream);
      writeStream.on('finish', resolve);
      writeStream.on('error', (e) => reject(new Error(e?.message || 'សរសេរឯកសារសំឡេងមិនបាន')));
    });
  } catch (ttsErr) {
    // ប្រសិនបើ Edge TTS គាំង ប្រើ Google TTS បម្រុងជំនួសដោយស្វ័យប្រវត្តិ
    const chunks = cleanText.match(/.{1,180}(\s|$)/g) || [cleanText.slice(0, 180)];
    const buffers = [];
    for (const chunk of chunks) {
      const gUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunk.trim())}&tl=km&client=tw-ob`;
      const res = await fetch(gUrl);
      if (!res.ok) throw new Error('បង្កើតសំឡេងខ្មែរមិនបាន (TTS Error)');
      const arrBuf = await res.arrayBuffer();
      buffers.push(Buffer.from(arrBuf));
    }
    fs.writeFileSync(outAudioPath, Buffer.concat(buffers));
  }
}

// 1. បង្ហោះ និងកាត់វីដេអូជាភាគរហ័ស
app.post('/api/upload-and-split', upload.single('video'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: 'មិនមានឯកសារវីដេអូ' });

    const splitSeconds = parseInt(req.body.splitSeconds || '60', 10);
    const baseName = path.parse(req.file.originalname).name.replace(/[^a-zA-Z0-9_\u1780-\u17FF-]/g, '_');
    const batchId = Date.now();
    const parts = [];

    if (splitSeconds <= 0) {
      const destPath = path.join(uploadDir, `${batchId}_part01.mp4`);
      fs.renameSync(req.file.path, destPath);
      parts.push({
        id: `${batchId}_1`,
        name: `${baseName}_ភាគ01.mp4`,
        filePath: destPath
      });
    } else {
      const pattern = path.join(uploadDir, `${batchId}_part%02d.mp4`);
      const cmd = `ffmpeg -y -i "${req.file.path}" -c copy -map 0 -segment_time ${splitSeconds} -f segment -reset_timestamps 1 "${pattern}"`;
      await execPromise(cmd);
      if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);

      const files = fs.readdirSync(uploadDir)
        .filter(f => f.startsWith(`${batchId}_part`) && f.endsWith('.mp4'))
        .sort();

      files.forEach((f, idx) => {
        const num = String(idx + 1).padStart(2, '0');
        parts.push({
          id: `${batchId}_${idx + 1}`,
          name: `${baseName}_ភាគ${num}.mp4`,
          filePath: path.join(uploadDir, f)
        });
      });
    }

    res.json({ success: true, parts });
  } catch (err) {
    console.error('Split error:', err);
    res.status(500).json({ success: false, error: err?.message || 'កាត់វីដេអូមិនបាន' });
  }
});

// 2. ដំណើរការបកប្រែ និងកាត់តវីដេអូនីមួយៗ
app.post('/api/process-part', (req, res) => {
  const {
    partId,
    filePath,
    apiKeys,
    voice,
    enableBlur,
    blurTopPct,
    blurHeightPct,
    bannerText,
    bannerColor
  } = req.body;

  if (!partId || !filePath) {
    return res.status(400).json({ success: false, error: 'ទិន្នន័យមិនគ្រប់គ្រាន់' });
  }

  jobs[partId] = { status: 'processing', progress: 5, step: 'កំពុងទាញយកសំឡេងពីវីដេអូ...' };
  res.json({ success: true });

  (async () => {
    const tempAudio = path.join(uploadDir, `${partId}_src.mp3`);
    const tempKhmerAudio = path.join(uploadDir, `${partId}_kh.mp3`);
    const outFileName = `${partId}_khmer.mp4`;
    const outVideoPath = path.join(outputDir, outFileName);

    try {
      // ជំហានទី ១: បំបែកសំឡេងដើមចេញពីវីដេអូ
      await execPromise(`ffmpeg -y -i "${filePath}" -vn -ac 1 -ar 16000 -b:a 32k "${tempAudio}"`);
      jobs[partId] = { status: 'processing', progress: 25, step: 'កំពុងឱ្យ AI ស្តាប់ និងបកប្រែជាភាសាខ្មែរ...' };

      // ជំហានទី ២: បកប្រែសំឡេងដោយប្រើ Gemini API
      const audioBase64 = fs.readFileSync(tempAudio).toString('base64');
      const prompt = `ស្តាប់សំឡេងនិយាយក្នុងវីដេអូនេះ រួចបកប្រែ និងសម្រាយជាភាសាខ្មែរឱ្យបានធម្មជាតិ ងាយស្តាប់ ដូចអ្នកនិទានរឿង ឬបញ្ចូលសំឡេងភាពយន្តខ្មែរ។ សរសេរតែអត្ថបទសម្រាប់អានជាភាសាខ្មែរសុទ្ធ មិនបាច់ដាក់ម៉ោង ឬពន្យល់បន្ថែមឡើយ។ ប្រសិនបើគ្មានសំឡេងនិយាយទេ សូមសរសេរថា "ទស្សនាវីដេអូបន្ត"។`;

      const khmerScript = await callGeminiUniversal(apiKeys || [], prompt, audioBase64, 'audio/mp3');
      jobs[partId] = { status: 'processing', progress: 55, step: 'កំពុងបង្កើតសំឡេងបញ្ចូលភាសាខ្មែរ...' };

      // ជំហានទី ៣: បង្កើតសំឡេងខ្មែរ
      await generateKhmerTTS(khmerScript, voice, tempKhmerAudio);
      jobs[partId] = { status: 'processing', progress: 75, step: 'កំពុងផ្គុំវីដេអូ 9:16 បិទអក្សរចិន និងដាក់ចំណងជើង...' };

      // ជំហានទី ៤: កាត់តវីដេអូ 9:16 + Blur បិទអក្សរចិន + ចំណងជើងខាងលើ
      const W = 720;
      const H = 1280;
      let filterComplex = `[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black[base]`;
      let currentVideo = '[base]';

      if (enableBlur) {
        const topPx = Math.round(((blurTopPct || 68) / 100) * H);
        const heightPx = Math.max(20, Math.round(((blurHeightPct || 14) / 100) * H));
        filterComplex += `;${currentVideo}split[v1][v2];[v2]crop=${W}:${heightPx}:0:${topPx},boxblur=15:5[blurred];[v1][blurred]overlay=0:${topPx}[vblur]`;
        currentVideo = '[vblur]';
      }

      if (bannerText && bannerText.trim()) {
        const safeText = bannerText.trim().replace(/[':\\]/g, '');
        const colorMap = { yellow: '#ffd166', white: '#ffffff', cyan: '#00f5d4' };
        const fontColor = colorMap[bannerColor] || '#ffd166';
        const fontPath = '/usr/share/fonts/truetype/noto/NotoSansKhmer-Bold.ttf';
        const fontOpt = fs.existsSync(fontPath) ? `fontfile=${fontPath}:` : '';
        filterComplex += `;${currentVideo}drawtext=${fontOpt}text='${safeText}':fontcolor=${fontColor}:fontsize=32:box=1:boxcolor=black@0.75:boxborderw=12:x=(w-text_w)/2:y=45[vout]`;
        currentVideo = '[vout]';
      }

      const audioMix = `[0:a]volume=0.15[orig_a];[1:a]volume=1.3[kh_a];[orig_a][kh_a]amix=inputs=2:duration=first:dropout_transition=2[aout]`;
      const fullFilter = `${filterComplex};${audioMix}`;

      const ffmpegCmd = `ffmpeg -y -i "${filePath}" -i "${tempKhmerAudio}" -filter_complex "${fullFilter}" -map "${currentVideo}" -map "[aout]" -c:v libx264 -preset ultrafast -crf 26 -c:a aac -b:a 128k -shortest "${outVideoPath}"`;
      await execPromise(ffmpegCmd);

      jobs[partId] = {
        status: 'done',
        progress: 100,
        step: 'រួចរាល់! ចុច Save ដើម្បីទាញយក',
        outputUrl: `/outputs/${outFileName}`
      };
    } catch (err) {
      console.error(`Part ${partId} error:`, err);
      const errMsg = err?.message || (typeof err === 'string' ? err : JSON.stringify(err)) || 'កំហុសមិនស្គាល់';
      jobs[partId] = {
        status: 'error',
        progress: 0,
        step: `បរាជ័យ៖ ${errMsg}`
      };
    } finally {
      if (fs.existsSync(tempAudio)) fs.unlinkSync(tempAudio);
      if (fs.existsSync(tempKhmerAudio)) fs.unlinkSync(tempKhmerAudio);
    }
  })();
});

// 3. ពិនិត្យស្ថានភាពដំណើរការ
app.get('/api/status/:partId', (req, res) => {
  const job = jobs[req.params.partId];
  if (!job) return res.json({ status: 'waiting', progress: 0, step: 'កំពុងរង់ចាំ...' });
  res.json(job);
});

// 4. ផ្លូវសម្រាប់ Render ពិនិត្យសុខភាព Server (Health Check)
app.get('/api/health', (req, res) => {
  res.status(200).json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`kungSao168 translateKhmer server running on port ${PORT}`);
});
                                           

const express = require('express');
const multer = require('multer');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static('public'));

// បង្កើត Folder សម្រាប់ផ្ទុកឯកសារបណ្តោះអាសន្ន
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const OUTPUT_DIR = path.join(__dirname, 'public', 'outputs');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });

const upload = multer({ dest: UPLOAD_DIR });

// ផ្ទុកស្ថានភាពការងារ (Jobs Queue)
const jobs = {};

// ប្រព័ន្ធប្តូរ API Keys ស្វ័យប្រវត្តិពេល Key ណាមួយអស់កូតា
async function callGeminiWithRotation(keys, prompt, audioBase64 = null, mimeType = 'audio/mp3') {
  const models = ['gemini-2.5-flash', 'gemini-3.5-flash', 'gemini-3.6-flash', 'gemini-3.8-flash'];
  let lastError = null;

  for (let k = 0; k < keys.length; k++) {
    const apiKey = keys[k].trim();
    if (!apiKey) continue;
    const genAI = new GoogleGenerativeAI(apiKey);

    for (const modelName of models) {
      try {
        const model = genAI.getGenerativeModel({ model: modelName });
        const parts = [{ text: prompt }];
        if (audioBase64) {
          parts.push({ inlineData: { data: audioBase64, mimeType } });
        }
        const result = await model.generateContent(parts);
        return result.response.text();
      } catch (err) {
        lastError = err;
        console.log(`Key #${k + 1} (${modelName}) បរាជ័យ កំពុងប្តូរ Key បន្ទាប់...`);
      }
    }
  }
  throw new Error('គ្រប់ API Keys ទាំងអស់បានពេញកូតា ឬមិនត្រឹមត្រូវ៖ ' + (lastError?.message || ''));
}

// ១. API កាត់វីដេអូធំមួយឱ្យទៅជាកង់ខ្លីៗដោយស្វ័យប្រវត្តិ (Auto Split)
app.post('/api/upload-and-split', upload.single('video'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'សូមជ្រើសរើសវីដេអូ' });

    const splitSeconds = parseInt(req.body.splitSeconds || '0', 10);
    const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8').replace(/\.[^/.]+$/, '');
    const batchId = Date.now().toString();
    const parts = [];

    if (splitSeconds > 0) {
      // កាត់វីដេអូមួយកង់ៗតាមវិនាទីដែលបានកំណត់
      const pattern = path.join(UPLOAD_DIR, `${batchId}_EP%02d.mp4`);
      const cmd = `ffmpeg -y -i "${req.file.path}" -c copy -map 0 -segment_time ${splitSeconds} -f segment -reset_timestamps 1 "${pattern}"`;
      await execPromise(cmd);

      const files = fs.readdirSync(UPLOAD_DIR).filter(f => f.startsWith(`${batchId}_EP`)).sort();
      files.forEach((f, idx) => {
        parts.push({
          id: `${batchId}_${idx + 1}`,
          name: `${originalName}_ភាគ${String(idx + 1).padStart(2, '0')}.mp4`,
          filePath: path.join(UPLOAD_DIR, f)
        });
      });
      fs.unlinkSync(req.file.path);
    } else {
      // មិនកាត់ (រក្សាទុកទាំងមូល)
      const destPath = path.join(UPLOAD_DIR, `${batchId}_EP01.mp4`);
      fs.renameSync(req.file.path, destPath);
      parts.push({
        id: `${batchId}_1`,
        name: `${originalName}.mp4`,
        filePath: destPath
      });
    }

    res.json({ success: true, parts });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ២. API ចាប់ផ្តើមដំណើរការបកប្រែ និងបញ្ចូលសំឡេងខ្មែរសម្រាប់ភាគនីមួយៗ
app.post('/api/process-part', async (req, res) => {
  const { partId, filePath, name, apiKeys, voice, enableBlur, bannerText, bannerColor, scrollAnim } = req.body;
  if (!apiKeys || apiKeys.length === 0) {
    return res.status(400).json({ error: 'សូមដាក់ Gemini API Key យ៉ាងតិច ១ ក្នុងផ្ទាំងកំណត់!' });
  }

  jobs[partId] = { status: 'processing', progress: 10, step: '1/5 កំពុងដកស្រង់សំឡេង...', outputUrl: null };
  res.json({ success: true, partId });

  (async () => {
    const audioPath = `${filePath}.mp3`;
    const ttsPath = `${filePath}_kh.mp3`;
    const outFileName = `kungSao168_${partId}.mp4`;
    const outPath = path.join(OUTPUT_DIR, outFileName);

    try {
      // ជំហានទី ១៖ ទាញសំឡេងចេញពីវីដេអូ
      await execPromise(`ffmpeg -y -i "${filePath}" -vn -acodec libmp3lame -ar 16000 -ac 1 -b:a 32k "${audioPath}"`);

      // ជំហានទី ២ និង ៣៖ ស្តាប់ និងបកប្រែជាភាសាខ្មែរដោយប្តូរ Key ស្វ័យប្រវត្តិ
      jobs[partId] = { status: 'processing', progress: 35, step: '2/5 AI ស្តាប់ និងបកប្រែជាខ្មែរ...' };
      const audioBase64 = fs.readFileSync(audioPath).toString('base64');
      const prompt = `ស្តាប់សំឡេងក្នុងវីដេអូនេះ រួចបកប្រែអត្ថន័យទាំងអស់ទៅជាភាសាខ្មែរសម្រាប់និយាយបញ្ចូលសំឡេងរឿងឱ្យបានធម្មជាតិ រលូន និងងាយស្តាប់។ សូមផ្តល់តែអត្ថបទភាសាខ្មែរសុទ្ធ មិនបាច់ដាក់ម៉ោង ឬពន្យល់បន្ថែមទេ។`;
      const khmerScript = await callGeminiWithRotation(apiKeys, prompt, audioBase64, 'audio/mp3');

      // ជំហានទី ៤៖ បង្កើតសំឡេងនិយាយភាសាខ្មែរ (Sreymom / Piseth)
      jobs[partId] = { status: 'processing', progress: 65, step: '3/5 បង្កើតសំឡេងខ្មែរ (Edge-TTS)...' };
      const selectedVoice = voice === 'male' ? 'km-KH-PisethNeural' : 'km-KH-SreymomNeural';
      const tts = new MsEdgeTTS();
      await tts.setMetadata(selectedVoice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const readable = tts.toStream(khmerScript.replace(/[*#_]/g, ''));
      const writeStream = fs.createWriteStream(ttsPath);
      await new Promise((resolve, reject) => {
        readable.pipe(writeStream);
        writeStream.on('finish', resolve);
        writeStream.on('error', reject);
      });

      // ជំហានទី ៥៖ រៀបចំទម្រង់ 9:16 + Blur អក្សរចិន + ដាក់អក្សររត់ + បញ្ចូលសំឡេងខ្មែរ
      jobs[partId] = { status: 'processing', progress: 85, step: '4/5 កំពុងផលិតវីដេអូ 9:16...' };
      let filters = [
        `scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:black`
      ];

      // បើកមុខងារ Blur បិទបាំងអក្សរចិនខាងក្រោម
      if (enableBlur) {
        filters.push(`split[main][blur];[blur]crop=720:170:0:940,boxblur=18:5[blurred];[main][blurred]overlay=0:940`);
      }

      // បើកមុខងារដាក់អក្សរចំណងជើង ឬអក្សររត់លើវីដេអូ
      if (bannerText && bannerText.trim() !== '') {
        const safeText = bannerText.replace(/['":]/g, '');
        const fontPath = '/usr/share/fonts/truetype/noto/NotoSansKhmer-Bold.ttf';
        const fontOpt = fs.existsSync(fontPath) ? `fontfile=${fontPath}:` : '';
        let yPos = '70';
        if (scrollAnim === 'scroll_up') yPos = 'h-mod(t*60\\,h)';
        if (scrollAnim === 'scroll_down') yPos = 'mod(t*60\\,h)';
        filters.push(`drawtext=${fontOpt}text='${safeText}':fontcolor=${bannerColor || 'yellow'}:fontsize=34:x=(w-text_w)/2:y=${yPos}:box=1:boxcolor=black@0.55:boxborderw=10`);
      }

      const filterComplex = filters.join(',');
      const renderCmd = `ffmpeg -y -i "${filePath}" -i "${ttsPath}" -filter_complex "${filterComplex}[v]" -map "[v]" -map 1:a -c:v libx264 -preset ultrafast -crf 26 -c:a aac -b:a 128k -shortest "${outPath}"`;
      await execPromise(renderCmd);

      // សម្អាតឯកសារបណ្តោះអាសន្ន
      [filePath, audioPath, ttsPath].forEach(p => { if (fs.existsSync(p)) fs.unlinkSync(p); });

      jobs[partId] = {
        status: 'done',
        progress: 100,
        step: '5/5 រួចរាល់ (100%)',
        outputUrl: `/outputs/${outFileName}`,
        script: khmerScript
      };
    } catch (err) {
      jobs[partId] = { status: 'error', progress: 0, step: 'បរាជ័យ៖ ' + err.message };
    }
  })();
});

// ៣. API ពិនិត្យភាគរយដំណើរការ
app.get('/api/status/:partId', (req, res) => {
  res.json(jobs[req.params.partId] || { status: 'not_found' });
});

app.get('/api/health', (req, res) => res.json({ status: 'ok', app: 'kungSao168 translateKhmer' }));

const PORT = process.env.PORT || 10000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`kungSao168 translateKhmer កំពុងដំណើរការលើ Port ${PORT}`);
});
      

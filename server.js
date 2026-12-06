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

const UPLOAD_DIR = path.join(__dirname, 'uploads');
const OUTPUT_DIR = path.join(__dirname, 'public', 'outputs');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });

const upload = multer({ dest: UPLOAD_DIR });
const jobs = {};

// ប្តូរ API Keys ស្វ័យប្រវត្តិ និងប្រើម៉ូដែលលឿនបំផុត
async function callGeminiFast(keys, prompt, audioBase64 = null, mimeType = 'audio/mp3') {
  const models = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.8-flash'];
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
        const text = result.response.text();
        if (text && text.trim()) return text.trim();
      } catch (err) {
        lastError = err;
        console.log(`Key #${k + 1} (${modelName}) error:`, err.message);
      }
    }
  }
  throw new Error(lastError?.message || 'API Key អស់កូតា ឬមានបញ្ហាការតភ្ជាប់');
}

// ១. កាត់វីដេអូមួយកង់ៗយ៉ាងលឿនបំផុត (Stream Copy មិនបាច់ Render ឡើងវិញ)
app.post('/api/upload-and-split', upload.single('video'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'សូមជ្រើសរើសវីដេអូ' });

    const splitSeconds = parseInt(req.body.splitSeconds || '0', 10);
    const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8').replace(/\.[^/.]+$/, '');
    const batchId = Date.now().toString();
    const parts = [];

    if (splitSeconds > 0) {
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
      if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    } else {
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

// ២. បកប្រែ និងបញ្ចូលសំឡេងខ្មែរលឿនរហ័ស + ប្រើទីតាំង Blur ដែលអ្នកប្រើរំកិល
app.post('/api/process-part', async (req, res) => {
  const {
    partId, filePath, apiKeys, voice, enableBlur,
    blurTopPct, blurHeightPct, bannerText, bannerColor, scrollAnim
  } = req.body;

  if (!apiKeys || apiKeys.length === 0) {
    return res.status(400).json({ error: 'សូមដាក់ Gemini API Key យ៉ាងតិច ១!' });
  }

  jobs[partId] = { status: 'processing', progress: 15, step: '1/4 ដកស្រង់សំឡេងរហ័ស...', outputUrl: null };
  res.json({ success: true, partId });

  (async () => {
    const audioPath = `${filePath}.mp3`;
    const ttsPath = `${filePath}_kh.mp3`;
    const outFileName = `kungSao168_${partId}.mp4`;
    const outPath = path.join(OUTPUT_DIR, outFileName);

    try {
      if (!fs.existsSync(filePath)) {
        throw new Error('ឯកសារវីដេអូត្រូវបានសម្អាត សូមបញ្ចូលវីដេអូម្តងទៀត');
      }

      // បង្រួមសំឡេងឱ្យតូចបំផុត (8kHz mono 16k bitrate) ដើម្បីឱ្យ AI បកប្រែលឿនក្នុង 2-3 វិនាទី
      await execPromise(`ffmpeg -y -i "${filePath}" -vn -acodec libmp3lame -ar 8000 -ac 1 -b:a 16k "${audioPath}"`);

      jobs[partId] = { status: 'processing', progress: 40, step: '2/4 AI កំពុងបកប្រែជាខ្មែរ...' };
      const audioBase64 = fs.readFileSync(audioPath).toString('base64');
      const prompt = `ស្តាប់សំឡេងនេះ រួចបកប្រែជាភាសាខ្មែរសម្រាប់និយាយបញ្ចូលសំឡេងរឿងឱ្យបានខ្លីខ្លឹម រលូន និងធម្មជាតិ។ ផ្តល់តែអត្ថបទខ្មែរសុទ្ធ មិនបាច់ដាក់ម៉ោងទេ។`;
      const khmerScript = await callGeminiFast(apiKeys, prompt, audioBase64, 'audio/mp3');

      jobs[partId] = { status: 'processing', progress: 70, step: '3/4 បង្កើតសំឡេងខ្មែរ...' };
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

      jobs[partId] = { status: 'processing', progress: 88, step: '4/4 ផលិតវីដេអូ 9:16...' };
      let filters = [
        `scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:black`
      ];

      // គណនាទីតាំង Blur តាមការអូសរំកិលរបស់អ្នកប្រើ (គិតជា % នៃកម្ពស់ 1280px)
      if (enableBlur) {
        const topPct = Math.max(0, Math.min(90, parseFloat(blurTopPct || 70)));
        const hPct = Math.max(5, Math.min(40, parseFloat(blurHeightPct || 13)));
        const yPx = Math.round((topPct / 100) * 1280);
        const hPx = Math.round((hPct / 100) * 1280);
        filters.push(`split[main][blur];[blur]crop=720:${hPx}:0:${yPx},boxblur=20:5[blurred];[main][blurred]overlay=0:${yPx}`);
      }

      if (bannerText && bannerText.trim() !== '') {
        const safeText = bannerText.replace(/['":]/g, '');
        const fontPath = '/usr/share/fonts/truetype/noto/NotoSansKhmer-Bold.ttf';
        const fontOpt = fs.existsSync(fontPath) ? `fontfile=${fontPath}:` : '';
        let yPos = '60';
        if (scrollAnim === 'scroll_up') yPos = 'h-mod(t*60\\,h)';
        if (scrollAnim === 'scroll_down') yPos = 'mod(t*60\\,h)';
        filters.push(`drawtext=${fontOpt}text='${safeText}':fontcolor=${bannerColor || 'yellow'}:fontsize=34:x=(w-text_w)/2:y=${yPos}:box=1:boxcolor=black@0.55:boxborderw=10`);
      }

      const filterComplex = filters.join(',');
      const renderCmd = `ffmpeg -y -i "${filePath}" -i "${ttsPath}" -filter_complex "${filterComplex}[v]" -map "[v]" -map 1:a -c:v libx264 -preset ultrafast -crf 28 -threads 2 -c:a aac -b:a 96k -shortest "${outPath}"`;
      await execPromise(renderCmd);

      [filePath, audioPath, ttsPath].forEach(p => { if (fs.existsSync(p)) fs.unlinkSync(p); });

      jobs[partId] = {
        status: 'done',
        progress: 100,
        step: 'រួចរាល់ (100%)',
        outputUrl: `/outputs/${outFileName}`
      };
    } catch (err) {
      console.error('Process Error:', err);
      jobs[partId] = {
        status: 'error',
        progress: 0,
        step: 'បរាជ័យ៖ ' + (err?.message || 'Server ពេញ RAM ឬអស់កូតា')
      };
    }
  })();
});

app.get('/api/status/:partId', (req, res) => {
  if (!jobs[req.params.partId]) {
    return res.json({ status: 'error', progress: 0, step: 'Server បាន Restart ដោយសារវីដេអូធំពេក សូមកាត់ភាគខ្លីជាងនេះ (1-2 នាទី)' });
  }
  res.json(jobs[req.params.partId]);
});

app.get('/api/health', (req, res) => res.json({ status: 'ok', app: 'kungSao168 translateKhmer' }));

const PORT = process.env.PORT || 10000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`kungSao168 translateKhmer running on port ${PORT}`);
});
  

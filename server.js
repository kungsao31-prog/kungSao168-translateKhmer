
'use strict';

const express = require('express');
const multer = require('multer');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');
const crypto = require('crypto');

const execFileAsync = promisify(execFile);
const app = express();

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 10000;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const OUTPUT_DIR = path.join(__dirname, 'public', 'outputs');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_DIR, { recursive: true });

const MAX_VIDEO_MB = Number(process.env.MAX_VIDEO_MB || 500);
const MAX_VIDEO_BYTES = MAX_VIDEO_MB * 1024 * 1024;

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '.mp4').slice(0, 10);
    cb(null, `${Date.now()}_${crypto.randomUUID()}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_VIDEO_BYTES,
    files: 1
  }
});

const jobs = Object.create(null);

function safeDelete(file) {
  try {
    if (file && fs.existsSync(file)) fs.unlinkSync(file);
  } catch (e) {
    console.error('Cleanup error:', e.message);
  }
}

function isUploadPath(file) {
  if (!file || typeof file !== 'string') return false;

  const resolved = path.resolve(file);
  return resolved.startsWith(UPLOAD_DIR + path.sep);
}

function parseTimeToSec(value) {
  const parts = value.split(':').map(Number);

  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }

  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }

  return 0;
}

function escapeDrawtext(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
    .replace(/\n/g, ' ');
}

function getApiKeys(bodyKeys) {
  const supplied = Array.isArray(bodyKeys)
    ? bodyKeys
    : typeof bodyKeys === 'string'
      ? bodyKeys.split(',')
      : [];

  return [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_2,
    ...supplied
  ]
    .filter(Boolean)
    .map(key => String(key).trim())
    .filter((key, index, array) =>
      key.length >= 15 && array.indexOf(key) === index
    );
}

// --------------------------------------------------
// GEMINI API
// AQ. keys use x-goog-api-key.
// Do not send the key in the URL.
// --------------------------------------------------

async function callGeminiUniversal(
  keys,
  prompt,
  audioBase64 = null,
  mimeType = 'audio/mpeg'
) {
  const apiKeys = getApiKeys(keys);

  if (!apiKeys.length) {
    throw new Error(
      'មិនមាន API Key។ សូមកំណត់ GEMINI_API_KEY ក្នុង Render។'
    );
  }

  const model = process.env.GEMINI_MODEL || 'gemini-3.8-flash';

  let lastError = '';

  for (let i = 0; i < apiKeys.length; i++) {
    const apiKey = apiKeys[i];

    try {
      const parts = [{ text: prompt }];

      if (audioBase64) {
        parts.push({
          inlineData: {
            mimeType,
            data: audioBase64
          }
        });
      }

      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        180000
      );

      let response;

      try {
        response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey
            },
            body: JSON.stringify({
              contents: [{
                role: 'user',
                parts
              }],
              generationConfig: {
                temperature: 0.2,
                maxOutputTokens: 8192
              }
            }),
            signal: controller.signal
          }
        );
      } finally {
        clearTimeout(timeout);
      }

      const data = await response.json();

      if (!response.ok) {
        lastError =
          data?.error?.message ||
          `Gemini HTTP ${response.status}`;

        console.error(
          `Gemini Key #${i + 1}: HTTP ${response.status}: ${lastError}`
        );

        continue;
      }

      const result = (data?.candidates?.[0]?.content?.parts || [])
        .filter(part => part.text)
        .map(part => part.text)
        .join('\n')
        .trim();

      if (result) {
        console.log('Gemini request successful:', model);
        return result;
      }

      lastError =
        data?.promptFeedback?.blockReason ||
        'AI មិនបានបញ្ជូនអត្ថបទត្រឡប់មកវិញ';

    } catch (err) {
      lastError = err.name === 'AbortError'
        ? 'AI ចំណាយពេលលើស ៣ នាទី'
        : err.message;

      console.error('Gemini connection error:', lastError);
    }
  }

  throw new Error('Gemini API បរាជ័យ៖ ' + lastError);
}

// --------------------------------------------------
// UPLOAD AND SPLIT VIDEO
// --------------------------------------------------

app.post(
  '/api/upload-and-split',
  upload.single('video'),
  async (req, res) => {
    let sourcePath = req.file?.path;

    try {
      if (!req.file) {
        return res.status(400).json({
          error: 'សូមជ្រើសរើសវីដេអូជាមុន'
        });
      }

      const splitSeconds = Math.max(
        0,
        Math.min(
          3600,
          parseInt(req.body.splitSeconds || '0', 10) || 0
        )
      );

      const originalName = path.basename(
        req.file.originalname || 'video.mp4',
        path.extname(req.file.originalname || '')
      );

      const batchId = `${Date.now()}_${crypto.randomUUID()}`;
      const parts = [];

      if (splitSeconds > 0) {
        const pattern = path.join(
          UPLOAD_DIR,
          `${batchId}_EP%03d.mp4`
        );

        await execFileAsync('ffmpeg', [
          '-y',
          '-i', sourcePath,
          '-map', '0',
          '-c', 'copy',
          '-f', 'segment',
          '-segment_time', String(splitSeconds),
          '-reset_timestamps', '1',
          '-segment_format', 'mp4',
          pattern
        ], {
          timeout: 600000,
          maxBuffer: 10 * 1024 * 1024
        });

        const files = fs.readdirSync(UPLOAD_DIR)
          .filter(name =>
            name.startsWith(`${batchId}_EP`) &&
            name.endsWith('.mp4')
          )
          .sort();

        if (!files.length) {
          throw new Error('មិនអាចបំបែកវីដេអូបាន');
        }

        files.forEach((name, index) => {
          const filePath = path.join(UPLOAD_DIR, name);

          parts.push({
            id: `${batchId}_${index + 1}`,
            name:
              `${originalName}_ភាគ${String(index + 1).padStart(2, '0')}.mp4`,
            filePath
          });
        });

        safeDelete(sourcePath);
        sourcePath = null;

      } else {
        const destination = path.join(
          UPLOAD_DIR,
          `${batchId}_EP001.mp4`
        );

        fs.renameSync(sourcePath, destination);
        sourcePath = null;

        parts.push({
          id: `${batchId}_1`,
          name: `${originalName}.mp4`,
          filePath: destination
        });
      }

      return res.json({
        success: true,
        parts
      });

    } catch (err) {
      safeDelete(sourcePath);

      console.error('Upload error:', err);

      return res.status(500).json({
        error: err.message || 'Upload failed'
      });
    }
  }
);

// --------------------------------------------------
// PROCESS VIDEO
// --------------------------------------------------

app.post('/api/process-part', async (req, res) => {
  const {
    partId,
    filePath,
    apiKeys,
    voice,
    enableBlur,
    blurTopPct,
    blurHeightPct,
    bannerText,
    bannerColor,
    scrollAnim
  } = req.body;

  if (!partId || typeof partId !== 'string') {
    return res.status(400).json({
      error: 'Part ID មិនត្រឹមត្រូវ'
    });
  }

  if (!isUploadPath(filePath) || !fs.existsSync(filePath)) {
    return res.status(400).json({
      error: 'មិនអាចរកឯកសារវីដេអូបាន។ សូម Upload ម្តងទៀត។'
    });
  }

  if (jobs[partId]?.status === 'processing') {
    return res.status(409).json({
      error: 'វីដេអូនេះកំពុងដំណើរការរួចហើយ'
    });
  }

  const keys = getApiKeys(apiKeys);

  if (!keys.length) {
    return res.status(400).json({
      error: 'សូមកំណត់ GEMINI_API_KEY ក្នុង Render'
    });
  }

  jobs[partId] = {
    status: 'processing',
    progress: 5,
    step: 'កំពុងចាប់ផ្ដើម...',
    outputUrl: null
  };

  // ឆ្លើយតបទៅ Frontend មុនចាប់ផ្ដើមការងារធ្ងន់
  res.json({
    success: true,
    partId
  });

  processVideo({
    partId,
    filePath,
    keys,
    voice,
    enableBlur,
    blurTopPct,
    blurHeightPct,
    bannerText,
    bannerColor,
    scrollAnim
  }).catch(err => {
    console.error('Unexpected process error:', err);

    jobs[partId] = {
      status: 'error',
      progress: 0,
      step: 'បរាជ័យ៖ ' + err.message,
      outputUrl: null
    };
  });
});

// --------------------------------------------------
// MAIN PROCESS
// --------------------------------------------------

async function processVideo(options) {
  const {
    partId,
    filePath,
    keys,
    voice,
    enableBlur,
    blurTopPct,
    blurHeightPct,
    bannerText,
    bannerColor,
    scrollAnim
  } = options;

  const audioPath = `${filePath}_source.mp3`;
  const mergedTtsPath = `${filePath}_khmer.mp3`;

  const outputName =
    `kungSao168_${partId.replace(/[^a-zA-Z0-9_-]/g, '_')}.mp4`;

  const outputPath = path.join(OUTPUT_DIR, outputName);

  const temporaryFiles = [
    audioPath,
    mergedTtsPath
  ];

  function update(progress, step) {
    jobs[partId] = {
      status: 'processing',
      progress,
      step,
      outputUrl: null
    };
  }

  try {
    if (!fs.existsSync(filePath)) {
      throw new Error('រកមិនឃើញវីដេអូដើម');
    }

    // 1. Extract audio
    update(10, '1/4 កំពុងដកស្រង់សំឡេង...');

    await execFileAsync('ffmpeg', [
      '-y',
      '-i', filePath,
      '-vn',
      '-acodec', 'libmp3lame',
      '-ar', '16000',
      '-ac', '1',
      '-b:a', '32k',
      audioPath
    ], {
      timeout: 600000,
      maxBuffer: 10 * 1024 * 1024
    });

    if (!fs.existsSync(audioPath)) {
      throw new Error('FFmpeg មិនអាចដកស្រង់សំឡេងបាន');
    }

    // 2. AI Translation
    update(30, '2/4 AI កំពុងស្តាប់ និងបកប្រែភាសាខ្មែរ...');

    const audioBase64 = fs.readFileSync(audioPath).toString('base64');

    const prompt = `
សូមស្តាប់សំឡេងក្នុងឯកសារនេះ ហើយបកប្រែរាល់ការសន្ទនាទៅជាភាសាខ្មែរ។

តម្រូវការ៖
1. បកប្រែគ្រប់ឃ្លាតាមលំដាប់ដើម។
2. កុំសង្ខេប និងកុំរំលងការសន្ទនា។
3. រក្សាអត្ថន័យ និងអារម្មណ៍របស់អ្នកនិយាយ។
4. កំណត់ម៉ោងចាប់ផ្ដើមរបស់ឃ្លានីមួយៗ។
5. ប្រើទម្រង់មួយបន្ទាត់មួយឃ្លា៖

[00:01] អត្ថបទខ្មែរ
[00:05] អត្ថបទខ្មែរ
[00:12] អត្ថបទខ្មែរ

សូមបញ្ជូនតែបញ្ជីឃ្លាតាមទម្រង់នេះ។
`;

    const rawLines = await callGeminiUniversal(
      keys,
      prompt,
      audioBase64,
      'audio/mpeg'
    );

    // បញ្ចេញ memory សំឡេងក្រោយពេលបញ្ចប់ការហៅ AI
    const segments = [];
    const lineRegex =
      /\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s*(.+)/g;

    let match;

    while ((match = lineRegex.exec(rawLines)) !== null) {
      const startSec = parseTimeToSec(match[1]);
      const text = match[2]
        .replace(/[*#_]/g, '')
        .trim();

      if (text) {
        segments.push({ startSec, text });
      }
    }

    if (!segments.length) {
      const cleanText = rawLines
        .replace(/[*#_]/g, '')
        .trim();

      if (cleanText) {
        segments.push({
          startSec: 0,
          text: cleanText
        });
      } else {
        throw new Error('AI មិនបានបកប្រែអត្ថបទ');
      }
    }

    // 3. Khmer TTS
    update(
      55,
      `3/4 កំពុងបង្កើតសំឡេងខ្មែរ ${segments.length} ឃ្លា...`
    );

    const selectedVoice =
      voice === 'male'
        ? 'km-KH-PisethNeural'
        : 'km-KH-SreymomNeural';

    const tts = new MsEdgeTTS();

    await tts.setMetadata(
      selectedVoice,
      OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3
    );

    const segmentFiles = [];

    for (let i = 0; i < segments.length; i++) {
      const segmentPath = `${filePath}_seg_${i}.mp3`;

      temporaryFiles.push(segmentPath);

      const readable = tts.toStream(segments[i].text);
      const writable = fs.createWriteStream(segmentPath);

      await new Promise((resolve, reject) => {
        readable.on('error', reject);
        writable.on('error', reject);
        writable.on('finish', resolve);
        readable.pipe(writable);
      });

      if (!fs.existsSync(segmentPath) ||
          fs.statSync(segmentPath).size === 0) {
        throw new Error(`មិនអាចបង្កើតសំឡេងឃ្លាទី ${i + 1}`);
      }

      segmentFiles.push({
        path: segmentPath,
        delayMs: Math.max(
          0,
          Math.round(segments[i].startSec * 1000)
        )
      });

      const progress = 55 +
        Math.round(((i + 1) / segments.length) * 20);

      update(
        progress,
        `3/4 បង្កើតសំឡេងខ្មែរ ${i + 1}/${segments.length}...`
      );
    }

    // Combine Khmer speech segments with correct timestamps
    const ttsInputs = [];
    const audioFilters = [];
    const audioLabels = [];

    segmentFiles.forEach((segment, index) => {
      ttsInputs.push('-i', segment.path);

      const inputIndex = index + 1;
      const label = `voice${index}`;

      audioFilters.push(
        `[${inputIndex}:a]adelay=${segment.delayMs}:all=1,volume=1.5[${label}]`
      );

      audioLabels.push(`[${label}]`);
    });

    audioFilters.push(
      `${audioLabels.join('')}amix=inputs=${segmentFiles.length}:duration=longest:normalize=0[aout]`
    );

    await execFileAsync('ffmpeg', [
      '-y',
      ...segmentFiles.flatMap(segment => ['-i', segment.path]),
      '-filter_complex', audioFilters.join(';'),
      '-map', '[aout]',
      '-c:a', 'libmp3lame',
      '-b:a', '128k',
      mergedTtsPath
    ], {
      timeout: 600000,
      maxBuffer: 10 * 1024 * 1024
    });

    // 4. Render video
    update(80, '4/4 កំពុងផលិតវីដេអូ 9:16...');

    const videoFilters = [
      'scale=720:1280:force_original_aspect_ratio=decrease',
      'pad=720:1280:(ow-iw)/2:(oh-ih)/2:black',
      'setsar=1'
    ];

    if (enableBlur) {
      const topPct = Math.max(
        0,
        Math.min(90, Number(blurTopPct) || 75)
      );

      const heightPct = Math.max(
        5,
        Math.min(40, Number(blurHeightPct) || 14)
      );

      const y = Math.round(topPct * 12.8);
      const height = Math.max(
        2,
        Math.round(heightPct * 12.8 / 2) * 2
      );

      videoFilters.push(
        `split[main][blursrc]`
      );

      videoFilters.push(
        `[blursrc]crop=720:${height}:0:${y},boxblur=20:5[blurred]`
      );

      videoFilters.push(
        `[main][blurred]overlay=0:${y}[vblur]`
      );
    }

    let videoGraph;

    if (enableBlur) {
      const blurGraph = videoFilters.slice(3).join(';');

      videoGraph =
        `[0:v]${videoFilters.slice(0, 3).join(',')},${videoFilters[3]}[main];` +
        `[main]split[main2][blursrc];` +
        `[blursrc]crop=720:${Math.max(2, Math.round(Math.max(5, Math.min(40, Number(blurHeightPct) || 14)) * 12.8 / 2) * 2)}:0:${Math.round(Math.max(0, Math.min(90, Number(blurTopPct) || 75)) * 12.8)},boxblur=20:5[blurred];` +
        `[main2][blurred]overlay=0:${Math.round(Math.max(0, Math.min(90, Number(blurTopPct) || 75)) * 12.8)}[v0]`;
    } else {
      videoGraph =
        `[0:v]scale=720:1280:force_original_aspect_ratio=decrease,` +
        `pad=720:1280:(ow-iw)/2:(oh-ih)/2:black,setsar=1[v0]`;
    }

    if (bannerText && String(bannerText).trim()) {
      const title = escapeDrawtext(
        String(bannerText).trim()
      );

      const color = /^(white|yellow|red|green|blue|black)$/i
        .test(bannerColor || '')
        ? bannerColor
        : 'yellow';

      const fontPath =
        '/usr/share/fonts/truetype/noto/NotoSansKhmer-Bold.ttf';

      const fontOption = fs.existsSync(fontPath)
        ? `fontfile='${fontPath}':`
        : '';

      let yPosition = '65';

      if (scrollAnim === 'scroll_up') {
        yPosition = 'h-mod(t*60\\,h)';
      } else if (scrollAnim === 'scroll_down') {
        yPosition = 'mod(t*60\\,h)';
      }

      videoGraph +=
        `;[v0]drawtext=${fontOption}` +
        `text='${title}':fontcolor=${color}:fontsize=38:` +
        `x=(w-text_w)/2:y=${yPosition}:` +
        `box=1:boxcolor=black@0.75:boxborderw=14[vout]`;
    } else {
      videoGraph += ';[v0]null[vout]';
    }

    const renderArgs = [
      '-y',
      '-i', filePath,
      '-i', mergedTtsPath,
      '-filter_complex',
      videoGraph,
      '-map', '[vout]',
      '-map', '1:a',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '26',
      '-threads', '1',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-movflags', '+faststart',
      '-shortest',
      outputPath
    ];

    await execFileAsync('ffmpeg', renderArgs, {
      timeout: 1800000,
      maxBuffer: 20 * 1024 * 1024
    });

    if (!fs.existsSync(outputPath) ||
        fs.statSync(outputPath).size === 0) {
      throw new Error('FFmpeg មិនបានបង្កើត MP4');
    }

    // Cleanup temporary files
    temporaryFiles.forEach(safeDelete);
    safeDelete(filePath);

    jobs[partId] = {
      status: 'done',
      progress: 100,
      step: 'រួចរាល់ (100%)',
      outputUrl: `/outputs/${outputName}`
    };

    console.log('Video completed:', outputName);

  } catch (err) {
    console.error('Process Error:', err);

    temporaryFiles.forEach(safeDelete);

    jobs[partId] = {
      status: 'error',
      progress: 0,
      step: 'បរាជ័យ៖ ' + (
        err?.message || 'សូមពិនិត្យ Backend និង API Key'
      ),
      outputUrl: null
    };
  }
}

// --------------------------------------------------
// STATUS
// --------------------------------------------------

app.get('/api/status/:partId', (req, res) => {
  const job = jobs[req.params.partId];

  if (!job) {
    return res.json({
      status: 'error',
      progress: 0,
      step: 'រកមិនឃើញការងារនេះ។ សូម Upload វីដេអូម្តងទៀត។'
    });
  }

  res.json(job);
});

// --------------------------------------------------
// HEALTH CHECK
// --------------------------------------------------

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    status: 'ok',
    app: 'kungSao168 translateKhmer',
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    model: process.env.GEMINI_MODEL || 'gemini-3.8-flash',
    ffmpeg: true
  });
});

// --------------------------------------------------
// MULTER ERROR HANDLER
// --------------------------------------------------

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(413).json({
      error: err.code === 'LIMIT_FILE_SIZE'
        ? `វីដេអូលើសទំហំអនុញ្ញាត ${MAX_VIDEO_MB} MB`
        : err.message
    });
  }

  console.error('Server error:', err);

  if (!res.headersSent) {
    res.status(500).json({
      error: err.message || 'Server error'
    });
  }
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

app.listen(PORT, '0.0.0.0', () => {
  console.log(
    `kungSao168 translateKhmer running on port ${PORT}`
  );
  console.log('Gemini model:', process.env.GEMINI_MODEL || 'gemini-3.8-flash');
  console.log('Gemini key configured:', Boolean(process.env.GEMINI_API_KEY));
});

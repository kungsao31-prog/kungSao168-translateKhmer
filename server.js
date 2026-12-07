
// --------------------------------------------------
// GEMINI API - AUTO KEY ROTATION + MODEL FALLBACK
// --------------------------------------------------

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function getGeminiModels() {
  const primary = process.env.GEMINI_MODEL || 'gemini-3.8-flash';

  const fallback = (
    process.env.GEMINI_FALLBACK_MODELS ||
    'gemini-3.5-flash-lite'
  )
    .split(',')
    .map(x => x.trim())
    .filter(Boolean);

  return [...new Set([primary, ...fallback])];
}

async function callGeminiUniversal(
  keys,
  prompt,
  audioBase64 = null,
  mimeType = 'audio/mpeg'
) {
  const apiKeys = getApiKeys(keys);

  if (!apiKeys.length) {
    throw new Error('មិនមាន API Key។ សូមកំណត់ GEMINI_API_KEY ក្នុង Render។');
  }

  const models = getGeminiModels();
  let lastError = 'Gemini មិនអាចដំណើរការបាន';

  for (const model of models) {
    console.log('Trying Gemini model:', model);

    let moveToNextModel = false;

    for (let keyIndex = 0; keyIndex < apiKeys.length; keyIndex++) {
      const apiKey = apiKeys[keyIndex];

      // សាកម្ដងទៀតសម្រាប់បញ្ហាបណ្ដោះអាសន្ន
      for (let attempt = 1; attempt <= 3; attempt++) {
        let response;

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

          const data = await response.json().catch(() => ({}));

          if (response.ok) {
            const result = (
              data?.candidates?.[0]?.content?.parts || []
            )
              .filter(part => part.text)
              .map(part => part.text)
              .join('\n')
              .trim();

            if (result) {
              console.log(
                `Gemini success: ${model}, Key #${keyIndex + 1}`
              );
              return result;
            }

            lastError =
              data?.promptFeedback?.blockReason ||
              'AI មិនបានបញ្ជូនអត្ថបទត្រឡប់មកវិញ';

            break;
          }

          const status = response.status;
          lastError =
            data?.error?.message ||
            `Gemini HTTP ${status}`;

          console.error(
            `Gemini ${model}, Key #${keyIndex + 1}, ` +
            `Attempt ${attempt}: HTTP ${status}: ${lastError}`
          );

          // API Key មិនត្រឹមត្រូវ ឬ Key អស់កូតា
          // សាក Key បន្ទាប់
          if (status === 401 || status === 403 || status === 429) {
            break;
          }

          // Model មិនមាន ឬមិនអាចប្រើបាន
          if (status === 404) {
            moveToNextModel = true;
            break;
          }

          // បញ្ហា Server ឬសមត្ថភាពបណ្ដោះអាសន្ន
          if ([500, 502, 503, 504].includes(status)) {
            if (attempt < 3) {
              await sleep(1500 * Math.pow(2, attempt - 1));
              continue;
            }

            moveToNextModel = true;
            break;
          }

          // កំហុសផ្សេងទៀត មិនគួរសាកដដែលៗ
          throw new Error(lastError);

        } catch (err) {
          lastError = err.name === 'AbortError'
            ? 'Gemini ចំណាយពេលលើស ៣ នាទី'
            : err.message;

          console.error('Gemini connection error:', lastError);

          if (attempt < 3) {
            await sleep(1500 * Math.pow(2, attempt - 1));
            continue;
          }

          moveToNextModel = true;
          break;
        }
      }

      if (moveToNextModel) break;
    }

    // បើ Model មួយមានបញ្ហា សាក Model បន្ទាប់
    if (moveToNextModel) {
      console.log('Switching to next Gemini model...');
    }
  }

  throw new Error(
    'Gemini API បរាជ័យគ្រប់ Key និង Model៖ ' + lastError
  );
      }
    

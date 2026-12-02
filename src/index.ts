#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { LinguaDirectClient } from './client.js';

const server = new McpServer({
  name: 'linguadirect',
  version: '1.0.0',
});

let cachedClient: LinguaDirectClient | null = null;
function getClient(): LinguaDirectClient {
  if (!cachedClient) {
    cachedClient = new LinguaDirectClient({
      apiKey: process.env.LINGUADIRECT_API_KEY || process.env.LD_API_KEY || '',
      baseUrl: process.env.LINGUADIRECT_API_BASE || undefined,
    });
  }
  return cachedClient;
}

function ok(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: typeof data === 'string' ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

function fail(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  };
}

// ── Text & Voice ─────────────────────────────────────────────────────────

server.tool(
  'translate_text',
  'Translate one text string or a batch of up to 50 strings across 300+ languages using lingua.direct API v2.',
  {
    text: z.string().optional().describe('Single text to translate (use either text or texts).'),
    texts: z.array(z.string()).max(50).optional().describe('Batch of up to 50 texts to translate (max 20,000 total chars).'),
    source: z.string().default('auto').describe('Source language code (e.g. "en", "nl") or "auto".'),
    target: z.string().describe('Target language code (e.g. "nl", "es", "de").'),
  },
  async ({ text, texts, source, target }) => {
    try {
      if (!text && (!texts || texts.length === 0)) {
        return fail('Provide either text or texts.');
      }
      const body = texts && texts.length > 0
        ? { texts, source, target }
        : { text, source, target };
      return ok(await getClient().postJson('/text/translate', body));
    } catch (err) {
      return fail(err);
    }
  },
);

server.tool(
  'text_to_speech',
  'Synthesize natural spoken MP3 audio from text (up to 2,000 characters). Saves to output_path when provided, otherwise returns base64 MP3.',
  {
    text: z.string().min(1).max(2000).describe('Text to speak (max 2,000 characters).'),
    language: z.string().describe('Language code with TTS support (e.g. "en", "nl", "es").'),
    output_path: z.string().optional().describe('Optional local file path to save the MP3 file (e.g. "./speech.mp3").'),
  },
  async ({ text, language, output_path }) => {
    try {
      return ok(await getClient().textToSpeech({ text, language, outputPath: output_path }));
    } catch (err) {
      return fail(err);
    }
  },
);

// ── Audio Clips & Async File Jobs ────────────────────────────────────────

server.tool(
  'transcribe_audio',
  'Transcribe a local audio clip (up to 25 MB, 120 seconds) to text.',
  {
    file_path: z.string().describe('Absolute or relative path to the local audio file (wav, mp3, m4a, ogg, webm).'),
    language: z.string().default('auto').describe('Spoken language code or "auto" for automatic detection.'),
  },
  async ({ file_path, language }) => {
    try {
      return ok(await getClient().transcribeAudio({ filePath: file_path, language }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.tool(
  'translate_audio',
  'Transcribe and translate a local audio clip (up to 25 MB, 120 seconds), optionally synthesizing and saving spoken audio.',
  {
    file_path: z.string().describe('Path to the local audio clip.'),
    source: z.string().default('auto').describe('Source language code or "auto".'),
    target: z.string().describe('Target language code.'),
    speech: z.boolean().default(false).describe('Return spoken TTS audio for the translation.'),
    output_audio_path: z.string().optional().describe('Optional path to write the synthesized MP3 audio.'),
  },
  async ({ file_path, source, target, speech, output_audio_path }) => {
    try {
      return ok(
        await getClient().translateAudio({
          filePath: file_path,
          source,
          target,
          speech: speech || Boolean(output_audio_path),
          outputAudioPath: output_audio_path,
        }),
      );
    } catch (err) {
      return fail(err);
    }
  },
);

server.tool(
  'create_audio_job',
  'Upload a longer audio or video file (up to 1 GB / 6 hours) for asynchronous translation into 1-5 languages with SRT/VTT subtitles.',
  {
    file_path: z.string().describe('Path to the local audio or video file.'),
    targets: z.array(z.string()).min(1).max(5).describe('1 to 5 target language codes (e.g. ["nl", "de"]).'),
    source: z.string().optional().describe('Optional source language code (omit or "auto" to auto-detect).'),
    webhook_url: z.string().url().optional().describe('Optional HTTPS webhook URL notified when the job finishes.'),
  },
  async ({ file_path, targets, source, webhook_url }) => {
    try {
      return ok(
        await getClient().createAudioJob({
          filePath: file_path,
          targets,
          source,
          webhookUrl: webhook_url,
        }),
      );
    } catch (err) {
      return fail(err);
    }
  },
);

server.tool(
  'get_audio_job',
  'Get the status and details of an asynchronous audio/video translation job.',
  {
    job_id: z.string().describe('Job ID returned by create_audio_job (e.g. "job_...").'),
  },
  async ({ job_id }) => {
    try {
      return ok(await getClient().getJson(`/audio/jobs/${encodeURIComponent(job_id)}`));
    } catch (err) {
      return fail(err);
    }
  },
);

server.tool(
  'get_audio_job_subtitles',
  'Download SRT or VTT subtitles from a completed audio/video translation job.',
  {
    job_id: z.string().describe('Completed job ID.'),
    lang: z.string().optional().describe('Target language code (defaults to first target language).'),
    format: z.enum(['srt', 'vtt']).default('srt').describe('Subtitle format: "srt" or "vtt".'),
    output_path: z.string().optional().describe('Optional local file path to save the subtitles.'),
  },
  async ({ job_id, lang, format, output_path }) => {
    try {
      const q = new URLSearchParams({ format });
      if (lang) q.set('lang', lang);
      const text = await getClient().getText(`/audio/jobs/${encodeURIComponent(job_id)}/subtitles?${q.toString()}`);
      if (output_path) {
        await writeFile(output_path, text, 'utf8');
        return ok({ saved_path: output_path, bytes: Buffer.byteLength(text, 'utf8'), format });
      }
      return ok(text);
    } catch (err) {
      return fail(err);
    }
  },
);

// ── Event Broadcasts ─────────────────────────────────────────────────────

server.tool(
  'create_broadcast',
  'Create a 1-to-many live event translation broadcast and return its ID, listener URL, QR code URL, and ingest info.',
  {
    title: z.string().max(200).describe('Title shown to audience members.'),
    source_lang: z.string().describe('Spoken language of the speaker (cannot be "auto", e.g. "en").'),
    source_type: z.enum(['rtmp', 'srt']).default('rtmp').describe('Encoder ingest type ("rtmp" or "srt"; WebSocket /send works with either).'),
    voice_langs: z.array(z.string()).optional().describe('Optional list of languages where spoken audio is enabled.'),
    tone: z.enum(['neutral', 'formal', 'informal']).optional().describe('Optional translation tone.'),
  },
  async ({ title, source_lang, source_type, voice_langs, tone }) => {
    try {
      const payload: Record<string, unknown> = { title, source_lang, source_type };
      if (voice_langs) payload.voice_langs = voice_langs;
      if (tone) payload.tone = tone;
      return ok(await getClient().postJson('/broadcasts', payload));
    } catch (err) {
      return fail(err);
    }
  },
);

server.tool(
  'list_broadcasts',
  'List event broadcasts on your lingua.direct account.',
  {
    status: z.enum(['draft', 'live', 'ended']).optional().describe('Optional status filter.'),
    limit: z.number().int().min(1).max(50).optional().describe('Max number of items (1-50).'),
  },
  async ({ status, limit }) => {
    try {
      const q = new URLSearchParams();
      if (status) q.set('status', status);
      if (limit) q.set('limit', String(limit));
      const qs = q.toString();
      return ok(await getClient().getJson(`/broadcasts${qs ? `?${qs}` : ''}`));
    } catch (err) {
      return fail(err);
    }
  },
);

server.tool(
  'stop_broadcast',
  'Stop a live broadcast.',
  {
    broadcast_id: z.string().describe('Broadcast ID to stop.'),
  },
  async ({ broadcast_id }) => {
    try {
      return ok(await getClient().postJson(`/broadcasts/${encodeURIComponent(broadcast_id)}/stop`));
    } catch (err) {
      return fail(err);
    }
  },
);

server.tool(
  'get_broadcast_transcript',
  'Fetch timestamped transcript cues for a broadcast, optionally in a specific target language.',
  {
    broadcast_id: z.string().describe('Broadcast ID.'),
    lang: z.string().optional().describe('Optional target language code.'),
  },
  async ({ broadcast_id, lang }) => {
    try {
      const q = lang ? `?lang=${encodeURIComponent(lang)}` : '';
      return ok(await getClient().getJson(`/broadcasts/${encodeURIComponent(broadcast_id)}/transcript${q}`));
    } catch (err) {
      return fail(err);
    }
  },
);

// ── Meeting Interpreter Bots ─────────────────────────────────────────────

server.tool(
  'create_meeting_bot',
  'Dispatch a live two-way interpreter bot into a Zoom, Google Meet, Microsoft Teams, Webex, GoTo Meeting, or Slack Huddles call.',
  {
    meeting_url: z.string().url().describe('Public HTTPS meeting URL.'),
    first_lang: z.string().describe('First language of the bidirectional pair (e.g. "en").'),
    second_lang: z.string().describe('Second language of the bidirectional pair (e.g. "nl").'),
    speak: z.boolean().default(true).describe('Speak translations into the call (false = silent captions only).'),
    display_name: z.string().max(80).optional().describe('Optional bot display name (default "lingua.direct Interpreter").'),
    tone: z.enum(['neutral', 'formal', 'informal']).optional().describe('Optional translation tone.'),
  },
  async ({ meeting_url, first_lang, second_lang, speak, display_name, tone }) => {
    try {
      const payload: Record<string, unknown> = { meeting_url, first_lang, second_lang, speak };
      if (display_name) payload.display_name = display_name;
      if (tone) payload.tone = tone;
      return ok(await getClient().postJson('/meetings', payload));
    } catch (err) {
      return fail(err);
    }
  },
);

server.tool(
  'get_meeting',
  'Check the live or final status, elapsed seconds, and shareable captions view_url of a meeting bot session.',
  {
    meeting_id: z.string().describe('Meeting ID returned by create_meeting_bot (e.g. "meeting_...").'),
  },
  async ({ meeting_id }) => {
    try {
      return ok(await getClient().getJson(`/meetings/${encodeURIComponent(meeting_id)}`));
    } catch (err) {
      return fail(err);
    }
  },
);

server.tool(
  'leave_meeting',
  'Remove an active interpreter bot from a meeting and settle billing.',
  {
    meeting_id: z.string().describe('Meeting ID to leave.'),
  },
  async ({ meeting_id }) => {
    try {
      return ok(await getClient().postJson(`/meetings/${encodeURIComponent(meeting_id)}/leave`));
    } catch (err) {
      return fail(err);
    }
  },
);

server.tool(
  'get_meeting_transcript',
  'Fetch the transcript and translations captured by a meeting interpreter bot.',
  {
    meeting_id: z.string().describe('Meeting ID.'),
    limit: z.number().int().min(1).max(200).optional().describe('Max number of segments (1-200).'),
  },
  async ({ meeting_id, limit }) => {
    try {
      const q = limit ? `?limit=${limit}` : '';
      return ok(await getClient().getJson(`/meetings/${encodeURIComponent(meeting_id)}/transcript${q}`));
    } catch (err) {
      return fail(err);
    }
  },
);

// ── Account & Languages ──────────────────────────────────────────────────

server.tool(
  'list_languages',
  'List supported lingua.direct languages and their STT, translate, and TTS capabilities (300+ languages).',
  {
    search: z.string().optional().describe('Optional filter by language code or name (e.g. "dutch" or "ar").'),
  },
  async ({ search }) => {
    try {
      const res = await getClient().getJson<{ languages?: Array<{ code: string; name?: string; native_name?: string }> }>('/languages');
      if (search && Array.isArray(res.languages)) {
        const q = search.toLowerCase();
        const filtered = res.languages.filter(
          (l) =>
            l.code.toLowerCase().includes(q) ||
            (l.name && l.name.toLowerCase().includes(q)) ||
            (l.native_name && l.native_name.toLowerCase().includes(q)),
        );
        return ok({ count: filtered.length, languages: filtered });
      }
      return ok(res);
    } catch (err) {
      return fail(err);
    }
  },
);

server.tool(
  'get_usage',
  'Check your lingua.direct EUR API wallet balance, daily spending cap, and today spend.',
  {},
  async () => {
    try {
      return ok(await getClient().getJson('/usage'));
    } catch (err) {
      return fail(err);
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[linguadirect-mcp] fatal:', err);
  process.exit(1);
});

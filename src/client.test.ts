import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LinguaDirectClient, LinguaDirectError } from './client.js';

function startMockServer() {
  const requests: Array<{ method: string; url: string; auth?: string; body?: string }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({
      method: req.method || '',
      url: req.url || '',
      auth: req.headers.authorization,
      body,
    });

    if (req.url === '/text/translate' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: 'Goedemorgen', detected_source: 'en' }));
      return;
    }
    if (req.url === '/text/speech' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(Buffer.from('ID3-FAKE-MP3'));
      return;
    }
    if (req.url === '/meetings' && req.method === 'POST') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'meeting_123', status: 'joining' }));
      return;
    }
    if (req.url === '/usage' && req.method === 'GET') {
      res.writeHead(401, { 'Content-Type': 'application/json', 'X-Request-Id': 'req-401' });
      res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'Invalid key.' } }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_found', message: 'Not found.' } }));
  });

  return new Promise<{ baseUrl: string; requests: typeof requests; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('LinguaDirectClient translates text, saves TTS MP3, creates meetings, and surfaces structured errors', async () => {
  const mock = await startMockServer();
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ld-mcp-test-'));
  try {
    const client = new LinguaDirectClient({ apiKey: 'ld_live_testkey', baseUrl: mock.baseUrl });

    const tr = await client.postJson<{ text: string }>('/text/translate', {
      text: 'Good morning',
      source: 'en',
      target: 'nl',
    });
    assert.equal(tr.text, 'Goedemorgen');
    assert.equal(mock.requests[0].auth, 'Bearer ld_live_testkey');

    const mp3Path = path.join(tmpDir, 'out.mp3');
    const tts = await client.textToSpeech({ text: 'Hello', language: 'en', outputPath: mp3Path });
    assert.equal(tts.saved_path, mp3Path);
    assert.equal((await readFile(mp3Path)).toString('utf8'), 'ID3-FAKE-MP3');

    const mtg = await client.postJson<{ id: string }>('/meetings', {
      meeting_url: 'https://meet.google.com/abc-defg-hij',
      first_lang: 'en',
      second_lang: 'nl',
      speak: true,
    });
    assert.equal(mtg.id, 'meeting_123');

    await assert.rejects(
      () => client.getJson('/usage'),
      (err: unknown) => {
        assert.ok(err instanceof LinguaDirectError);
        assert.equal(err.status, 401);
        assert.equal(err.code, 'unauthorized');
        assert.equal(err.requestId, 'req-401');
        return true;
      },
    );

    // Ensure multipart helper reads a file without throwing before HTTP call.
    const dummyWav = path.join(tmpDir, 'clip.wav');
    await writeFile(dummyWav, Buffer.from('RIFF'));
    await assert.rejects(
      () => client.transcribeAudio({ filePath: dummyWav, language: 'en' }),
      (err: unknown) => err instanceof LinguaDirectError && err.status === 404,
    );
  } finally {
    await mock.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

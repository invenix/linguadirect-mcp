import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface LinguaDirectClientOptions {
  apiKey: string;
  baseUrl?: string;
}

export class LinguaDirectError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;

  constructor(status: number, code: string, message: string, requestId?: string) {
    super(`${code} (HTTP ${status}): ${message}${requestId ? ` [request_id=${requestId}]` : ''}`);
    this.name = 'LinguaDirectError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

function guessAudioMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.wav': return 'audio/wav';
    case '.mp3': return 'audio/mpeg';
    case '.m4a': return 'audio/mp4';
    case '.ogg': return 'audio/ogg';
    case '.webm': return 'audio/webm';
    case '.flac': return 'audio/flac';
    case '.mp4': return 'video/mp4';
    case '.mov': return 'video/quicktime';
    case '.mkv': return 'video/x-matroska';
    default: return 'application/octet-stream';
  }
}

export class LinguaDirectClient {
  readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(opts: LinguaDirectClientOptions) {
    if (!opts.apiKey || !opts.apiKey.trim()) {
      throw new Error('LINGUADIRECT_API_KEY is required. Create a key at https://lingua.direct/developers/keys');
    }
    this.apiKey = opts.apiKey.trim();
    this.baseUrl = (opts.baseUrl || 'https://lingua.direct/api/v2').replace(/\/+$/, '');
  }

  private async requestRaw(
    method: string,
    endpointPath: string,
    init?: {
      jsonBody?: unknown;
      formData?: FormData;
      accept?: string;
    },
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
    };
    if (init?.accept) {
      headers.Accept = init.accept;
    }

    let body: BodyInit | undefined;
    if (init?.formData) {
      body = init.formData;
    } else if (init?.jsonBody !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(init.jsonBody);
    }

    const res = await fetch(`${this.baseUrl}${endpointPath}`, {
      method,
      headers,
      body,
    });

    if (!res.ok) {
      const requestId = res.headers.get('x-request-id') || undefined;
      let code = 'http_error';
      let message = res.statusText || 'Request failed';
      try {
        const errJson = (await res.json()) as { error?: { code?: string; message?: string } };
        if (errJson?.error?.code) code = errJson.error.code;
        if (errJson?.error?.message) message = errJson.error.message;
      } catch {
        // fallback to statusText
      }
      throw new LinguaDirectError(res.status, code, message, requestId);
    }

    return res;
  }

  async getJson<T = unknown>(endpointPath: string): Promise<T> {
    const res = await this.requestRaw('GET', endpointPath);
    return (await res.json()) as T;
  }

  async postJson<T = unknown>(endpointPath: string, payload?: unknown): Promise<T> {
    const res = await this.requestRaw('POST', endpointPath, { jsonBody: payload ?? {} });
    return (await res.json()) as T;
  }

  async deleteJson<T = unknown>(endpointPath: string): Promise<T> {
    const res = await this.requestRaw('DELETE', endpointPath);
    return (await res.json()) as T;
  }

  async getText(endpointPath: string): Promise<string> {
    const res = await this.requestRaw('GET', endpointPath);
    return await res.text();
  }

  async textToSpeech(params: {
    text: string;
    language: string;
    outputPath?: string;
  }): Promise<{ saved_path?: string; bytes: number; content_type: string; audio_base64?: string }> {
    const res = await this.requestRaw('POST', '/text/speech', {
      jsonBody: { text: params.text, language: params.language },
      accept: 'audio/mpeg',
    });
    const contentType = res.headers.get('content-type') || 'audio/mpeg';
    const buf = Buffer.from(await res.arrayBuffer());
    if (params.outputPath) {
      await writeFile(params.outputPath, buf);
      return { saved_path: params.outputPath, bytes: buf.length, content_type: contentType };
    }
    return { bytes: buf.length, content_type: contentType, audio_base64: buf.toString('base64') };
  }

  async transcribeAudio(params: {
    filePath: string;
    language?: string;
  }): Promise<unknown> {
    const data = await readFile(params.filePath);
    const form = new FormData();
    form.append('audio', new Blob([data], { type: guessAudioMime(params.filePath) }), path.basename(params.filePath));
    form.append('language', params.language || 'auto');
    const res = await this.requestRaw('POST', '/audio/transcribe', { formData: form });
    return await res.json();
  }

  async translateAudio(params: {
    filePath: string;
    source?: string;
    target: string;
    speech?: boolean;
    outputAudioPath?: string;
  }): Promise<Record<string, unknown>> {
    const data = await readFile(params.filePath);
    const form = new FormData();
    form.append('audio', new Blob([data], { type: guessAudioMime(params.filePath) }), path.basename(params.filePath));
    form.append('source', params.source || 'auto');
    form.append('target', params.target);
    form.append('speech', String(params.speech ?? Boolean(params.outputAudioPath)));

    const res = await this.requestRaw('POST', '/audio/translate', { formData: form });
    const json = (await res.json()) as Record<string, unknown>;
    if (params.outputAudioPath && typeof json.audio_base64 === 'string' && json.audio_base64) {
      const audioBuf = Buffer.from(json.audio_base64, 'base64');
      await writeFile(params.outputAudioPath, audioBuf);
      return {
        ...json,
        audio_base64: `<saved ${audioBuf.length} bytes to ${params.outputAudioPath}>`,
        saved_audio_path: params.outputAudioPath,
      };
    }
    return json;
  }

  async createAudioJob(params: {
    filePath: string;
    targets: string[];
    source?: string;
    webhookUrl?: string;
  }): Promise<unknown> {
    const data = await readFile(params.filePath);
    const form = new FormData();
    form.append('file', new Blob([data], { type: guessAudioMime(params.filePath) }), path.basename(params.filePath));
    form.append('targets', params.targets.join(','));
    if (params.source && params.source !== 'auto') {
      form.append('source', params.source);
    }
    if (params.webhookUrl) {
      form.append('webhook_url', params.webhookUrl);
    }
    const res = await this.requestRaw('POST', '/audio/jobs', { formData: form });
    return await res.json();
  }
}

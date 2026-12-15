import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

// Mock config: authenticate with username/password (Basic Auth)
const mockConfig: { simplifierBaseUrl: string; username?: string; password?: string; apiToken?: string; httpRequestLogFile?: string } = {
  simplifierBaseUrl: 'https://sf.test',
  username: 'user',
  password: 'secret',
};
jest.mock('../../src/config', () => ({
  config: mockConfig,
}));

jest.mock('../../src/client/basicauth', () => ({
  login: jest.fn(),
}));

import { SimplifierClient } from '../../src/client/simplifier-client';
import { login } from '../../src/client/basicauth';

global.fetch = jest.fn();

describe('SimplifierClient with username/password and rawRequest', () => {
  const mockFetch = global.fetch as jest.MockedFunction<typeof fetch>;
  let client: SimplifierClient;

  beforeEach(() => {
    client = new SimplifierClient();
    mockFetch.mockReset();
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ success: true, result: [] }) } as Response);
  });

  afterEach(() => {
    delete mockConfig.httpRequestLogFile;
    delete mockConfig.apiToken;
  });

  it('sends Basic Auth without logging in', async () => {
    await client.makeRequest('/UserInterface/api/connectors');
    const headers = mockFetch.mock.calls[0]![1]!.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Basic ${Buffer.from('user:secret').toString('base64')}`);
    expect(headers.SimplifierToken).toBeUndefined();
    expect(login).not.toHaveBeenCalled();
    expect(client.getAuthMode()).toBe('basic');
  });

  it('prefers the API token when configured', () => {
    mockConfig.apiToken = 'pat';
    expect(client.getAuthMode()).toBe('apiToken');
  });

  it('rawRequest adds auth, keeps caller headers and does not force a JSON content type', async () => {
    const response = new Response('raw', { status: 500 });
    mockFetch.mockResolvedValue(response);
    const form = new FormData();
    const result = await client.rawRequest('/UserInterface/api/html5Uploader', { method: 'POST', body: form, headers: { 'X-Test': '1' } }, 'MCP Tool: utcp');

    expect(result).toBe(response); // no throw on non-2xx
    const [url, init] = mockFetch.mock.calls[0]!;
    const headers = init!.headers as Record<string, string>;
    expect(url).toBe('https://sf.test/UserInterface/api/html5Uploader');
    expect(headers['Content-Type']).toBeUndefined();
    expect(headers['X-Test']).toBe('1');
    expect(headers.Authorization).toMatch(/^Basic /);
    expect(headers['X-MCP-TRACKING-CONTEXT']).toBe('MCP Tool: utcp');
    expect(init!.redirect).toBe('manual');
  });

  it('rawRequest accepts absolute URLs on the configured origin only', async () => {
    await client.rawRequest('https://sf.test/client/2.0/ping');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await expect(client.rawRequest('https://evil.test/steal')).rejects.toThrow(/Refusing to send credentials/);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('redacts the Authorization header in the request log', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-log-'));
    mockConfig.httpRequestLogFile = join(dir, 'requests.log');
    await client.rawRequest('/client/2.0/ping');
    const log = await readFile(mockConfig.httpRequestLogFile, 'utf8');
    expect(log).toContain('***REDACTED***');
    expect(log).not.toContain(Buffer.from('user:secret').toString('base64'));
    await rm(dir, { recursive: true, force: true });
  });
});

// Set up environment before importing config module
process.env.SIMPLIFIER_BASE_URL = 'http://localhost:8080';
process.env.SIMPLIFIER_TOKEN = 'test-token';
// Clear credentials file if it exists in the environment
delete process.env.SIMPLIFIER_CREDENTIALS_FILE;
delete process.env.SIMPLIFIER_APITOKEN;

// Don't use the global mock for this test
jest.unmock('../src/config');

import { validateConfig } from '../src/config';

describe('Configuration', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...originalEnv };
    // Set required environment variables for tests
    process.env.SIMPLIFIER_TOKEN = 'test-token';
    delete process.env.SIMPLIFIER_APITOKEN;
    delete process.env.SIMPLIFIER_CREDENTIALS_FILE;
    delete process.env.SIMPLIFIER_USERNAME;
    delete process.env.SIMPLIFIER_PASSWORD;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('validateConfig', () => {
    it('should validate required SIMPLIFIER_BASE_URL', () => {
      delete process.env.SIMPLIFIER_BASE_URL;

      expect(() => validateConfig()).toThrow(
        'SIMPLIFIER_BASE_URL environment variable is required'
      );
    });

    it('should validate SIMPLIFIER_BASE_URL format', () => {
      process.env.SIMPLIFIER_BASE_URL = 'not-a-url';

      expect(() => validateConfig()).toThrow(
        'SIMPLIFIER_BASE_URL must be a valid URL'
      );
    });

    it('should accept valid HTTP URL', () => {
      process.env.SIMPLIFIER_BASE_URL = 'http://localhost:8080';

      const config = validateConfig();

      expect(config.simplifierBaseUrl).toBe('http://localhost:8080');
    });

    it('should accept valid HTTPS URL', () => {
      process.env.SIMPLIFIER_BASE_URL = 'https://example.com/api';
      process.env.NODE_ENV = 'production';

      const config = validateConfig();

      expect(config.simplifierBaseUrl).toBe('https://example.com/api');
    });

    it('should require one of SIMPLIFIER_TOKEN, SIMPLIFIER_APITOKEN or SIMPLIFIER_CREDENTIALS_FILE', () => {
      process.env.SIMPLIFIER_BASE_URL = 'http://localhost:8080';
      delete process.env.SIMPLIFIER_TOKEN;
      delete process.env.SIMPLIFIER_CREDENTIALS_FILE;

      expect(() => validateConfig()).toThrow(
        'Either variable SIMPLIFIER_TOKEN with an actual token, SIMPLIFIER_APITOKEN with a personal access token, SIMPLIFIER_CREDENTIALS_FILE pointing to a valid credentials file or SIMPLIFIER_USERNAME and SIMPLIFIER_PASSWORD must be set!'
      );
    });

    it('should accept SIMPLIFIER_TOKEN when set', () => {
      process.env.SIMPLIFIER_BASE_URL = 'http://localhost:8080';
      process.env.SIMPLIFIER_TOKEN = 'test-token-123';
      delete process.env.SIMPLIFIER_CREDENTIALS_FILE;

      const config = validateConfig();

      expect(config.simplifierToken).toBe('test-token-123');
      expect(config.credentialsFile).toBeUndefined();
    });

    it('should accept SIMPLIFIER_CREDENTIALS_FILE when set', () => {
      process.env.SIMPLIFIER_BASE_URL = 'http://localhost:8080';
      delete process.env.SIMPLIFIER_TOKEN;
      process.env.SIMPLIFIER_CREDENTIALS_FILE = '/path/to/credentials.json';

      const config = validateConfig();

      expect(config.credentialsFile).toBe('/path/to/credentials.json');
      expect(config.simplifierToken).toBeUndefined();
    });

    it('should reject when both SIMPLIFIER_TOKEN and SIMPLIFIER_CREDENTIALS_FILE are set', () => {
      process.env.SIMPLIFIER_BASE_URL = 'http://localhost:8080';
      process.env.SIMPLIFIER_TOKEN = 'test-token-123';
      process.env.SIMPLIFIER_CREDENTIALS_FILE = '/path/to/credentials.json';

      expect(() => validateConfig()).toThrow(
        'Only one of SIMPLIFIER_TOKEN, SIMPLIFIER_APITOKEN, SIMPLIFIER_CREDENTIALS_FILE and SIMPLIFIER_USERNAME/SIMPLIFIER_PASSWORD may be set. Please use only one authentication method.'
      );
    });

    it('should accept SIMPLIFIER_APITOKEN when set', () => {
      process.env.SIMPLIFIER_BASE_URL = 'http://localhost:8080';
      delete process.env.SIMPLIFIER_TOKEN;
      process.env.SIMPLIFIER_APITOKEN = 'test-pat';

      const config = validateConfig();

      expect(config.apiToken).toBe('test-pat');
      expect(config.simplifierToken).toBeUndefined();
      expect(config.credentialsFile).toBeUndefined();
    });

    it('should reject when both SIMPLIFIER_APITOKEN and SIMPLIFIER_TOKEN are set', () => {
      process.env.SIMPLIFIER_BASE_URL = 'http://localhost:8080';
      process.env.SIMPLIFIER_TOKEN = 'test-token-123';
      process.env.SIMPLIFIER_APITOKEN = 'test-pat';

      expect(() => validateConfig()).toThrow(
        'Only one of SIMPLIFIER_TOKEN, SIMPLIFIER_APITOKEN, SIMPLIFIER_CREDENTIALS_FILE and SIMPLIFIER_USERNAME/SIMPLIFIER_PASSWORD may be set. Please use only one authentication method.'
      );
    });

    it('should reject when both SIMPLIFIER_APITOKEN and SIMPLIFIER_CREDENTIALS_FILE are set', () => {
      process.env.SIMPLIFIER_BASE_URL = 'http://localhost:8080';
      delete process.env.SIMPLIFIER_TOKEN;
      process.env.SIMPLIFIER_APITOKEN = 'test-pat';
      process.env.SIMPLIFIER_CREDENTIALS_FILE = '/path/to/credentials.json';

      expect(() => validateConfig()).toThrow(
        'Only one of SIMPLIFIER_TOKEN, SIMPLIFIER_APITOKEN, SIMPLIFIER_CREDENTIALS_FILE and SIMPLIFIER_USERNAME/SIMPLIFIER_PASSWORD may be set. Please use only one authentication method.'
      );
    });

    it('should accept SIMPLIFIER_USERNAME and SIMPLIFIER_PASSWORD', () => {
      process.env.SIMPLIFIER_BASE_URL = 'http://localhost:8080';
      delete process.env.SIMPLIFIER_TOKEN;
      process.env.SIMPLIFIER_USERNAME = 'user';
      process.env.SIMPLIFIER_PASSWORD = 'secret';

      const config = validateConfig();

      expect(config.username).toBe('user');
      expect(config.password).toBe('secret');
      expect(config.simplifierToken).toBeUndefined();
    });

    it('should require SIMPLIFIER_USERNAME and SIMPLIFIER_PASSWORD together', () => {
      process.env.SIMPLIFIER_BASE_URL = 'http://localhost:8080';
      delete process.env.SIMPLIFIER_TOKEN;
      process.env.SIMPLIFIER_USERNAME = 'user';

      expect(() => validateConfig()).toThrow('SIMPLIFIER_USERNAME and SIMPLIFIER_PASSWORD must be set together.');
    });

    it('should reject username/password combined with another auth method', () => {
      process.env.SIMPLIFIER_BASE_URL = 'http://localhost:8080';
      process.env.SIMPLIFIER_TOKEN = 'test-token-123';
      process.env.SIMPLIFIER_USERNAME = 'user';
      process.env.SIMPLIFIER_PASSWORD = 'secret';

      expect(() => validateConfig()).toThrow(/Only one of/);
    });
  });

  describe('UTCP and transport settings', () => {
    beforeEach(() => {
      process.env.SIMPLIFIER_BASE_URL = 'http://localhost:8080';
    });

    it('defaults to utcp mode meta, stdio transport and write guard enabled', () => {
      delete process.env.SIMPLIFIER_UTCP_MODE;
      delete process.env.MCP_TRANSPORT;
      delete process.env.SIMPLIFIER_UTCP_ALLOW_WRITES;
      const config = validateConfig();
      expect(config.utcp.mode).toBe('meta');
      expect(config.utcp.allowWrites).toBe(false);
      expect(config.transport).toBe('stdio');
      expect(config.http.host).toBe('127.0.0.1');
    });

    it('parses utcp lists and flags', () => {
      process.env.SIMPLIFIER_UTCP_MODE = 'all';
      process.env.SIMPLIFIER_UTCP_TAGS = 'transport, users';
      process.env.SIMPLIFIER_UTCP_READONLY = 'true';
      const config = validateConfig();
      expect(config.utcp.mode).toBe('all');
      expect(config.utcp.includeTags).toEqual(['transport', 'users']);
      expect(config.utcp.readOnly).toBe(true);
    });

    it('allows OAuth without server credentials but requires http transport and a public URL', () => {
      delete process.env.SIMPLIFIER_TOKEN;
      process.env.MCP_AUTH = 'oauth';
      process.env.MCP_TRANSPORT = 'http';
      process.env.MCP_PUBLIC_URL = 'https://mcp.example.com/';
      const config = validateConfig();
      expect(config.hasServerCredentials).toBe(false);
      expect(config.http.auth).toBe('oauth');
      expect(config.http.publicUrl).toBe('https://mcp.example.com');
      expect(config.http.oauth.loginMethods).toEqual(['apitoken', 'password', 'token']);

      process.env.MCP_PUBLIC_URL = 'http://mcp.example.com';
      expect(() => validateConfig()).toThrow(/must use https/);
      delete process.env.MCP_PUBLIC_URL;
      expect(() => validateConfig()).toThrow(/requires MCP_PUBLIC_URL/);
      process.env.MCP_PUBLIC_URL = 'https://mcp.example.com';
      process.env.MCP_TRANSPORT = 'stdio';
      expect(() => validateConfig()).toThrow(/requires MCP_TRANSPORT=http/);

      process.env.MCP_TRANSPORT = 'http';
      process.env.MCP_OAUTH_LOGIN_METHODS = 'apitoken,magic';
      expect(() => validateConfig()).toThrow(/unknown method 'magic'/);

      delete process.env.MCP_AUTH;
      delete process.env.MCP_TRANSPORT;
      delete process.env.MCP_PUBLIC_URL;
      delete process.env.MCP_OAUTH_LOGIN_METHODS;
    });

    it('still requires server credentials without OAuth and derives bearer mode from the token', () => {
      delete process.env.SIMPLIFIER_TOKEN;
      expect(() => validateConfig()).toThrow(/Either variable/);
      process.env.SIMPLIFIER_TOKEN = 'x';
      process.env.MCP_HTTP_AUTH_TOKEN = 'secret';
      expect(validateConfig().http.auth).toBe('bearer');
      delete process.env.MCP_HTTP_AUTH_TOKEN;
      expect(validateConfig().http.auth).toBe('none');
    });

    it('defaults file access to inline for http and local for stdio', () => {
      delete process.env.SIMPLIFIER_UTCP_FILE_ACCESS;
      process.env.MCP_TRANSPORT = 'http';
      expect(validateConfig().utcp.fileAccess).toBe('inline');
      process.env.MCP_TRANSPORT = 'stdio';
      expect(validateConfig().utcp.fileAccess).toBe('local');
      process.env.SIMPLIFIER_UTCP_FILE_ACCESS = 'inline';
      expect(validateConfig().utcp.fileAccess).toBe('inline');
      process.env.SIMPLIFIER_UTCP_FILE_ACCESS = 'disk';
      expect(() => validateConfig()).toThrow(/SIMPLIFIER_UTCP_FILE_ACCESS/);
      delete process.env.SIMPLIFIER_UTCP_FILE_ACCESS;
      delete process.env.MCP_TRANSPORT;
    });

    it('rejects invalid utcp mode and transport', () => {
      process.env.SIMPLIFIER_UTCP_MODE = 'everything';
      expect(() => validateConfig()).toThrow(/SIMPLIFIER_UTCP_MODE/);
      process.env.SIMPLIFIER_UTCP_MODE = 'meta';
      process.env.MCP_TRANSPORT = 'sse';
      expect(() => validateConfig()).toThrow(/MCP_TRANSPORT/);
    });
  });
});

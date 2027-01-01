import { describe, expect, it } from 'vitest';
import { detectChapaApiVersion, resolveChapaBaseUrl } from './payment.js';

describe('Chapa API version selection', () => {
  it('detects v2 from newer CHAPA_TEST_ keys even when the old v1 base URL is configured', () => {
    const key = 'CHAPA_TEST_PRIV_example';
    const version = detectChapaApiVersion(key, 'https://api.chapa.co/v1');
    expect(version).toBe('v2');
    expect(resolveChapaBaseUrl(version, 'https://api.chapa.co/v1')).toBe(
      'https://api.chapa.global/v2',
    );
  });

  it('detects v2 from live keys and api.chapa.global base URLs', () => {
    expect(detectChapaApiVersion('CHAPA_LIVE_PRIV_example', '')).toBe('v2');
    expect(detectChapaApiVersion('legacy-key', 'https://api.chapa.global')).toBe('v2');
    expect(resolveChapaBaseUrl('v2', 'https://api.chapa.global')).toBe(
      'https://api.chapa.global/v2',
    );
    expect(resolveChapaBaseUrl('v2', 'https://api.chapa.global/v2')).toBe(
      'https://api.chapa.global/v2',
    );
  });

  it('keeps legacy CHASECK keys on v1', () => {
    const key = 'CHASECK_TEST-example';
    const version = detectChapaApiVersion(key, 'https://api.chapa.global/v2');
    expect(version).toBe('v1');
    expect(resolveChapaBaseUrl(version, 'https://api.chapa.global/v2')).toBe(
      'https://api.chapa.co/v1',
    );
    expect(resolveChapaBaseUrl(version, 'https://api.chapa.co/v1')).toBe(
      'https://api.chapa.co/v1',
    );
  });
});

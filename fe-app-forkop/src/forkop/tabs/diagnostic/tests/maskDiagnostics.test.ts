import { describe, expect, it } from 'vitest';
import {
  formatMaskedSingBoxConfig,
  maskGlobalCheckText,
  maskSingBoxConfigValue,
} from '../helpers/maskDiagnostics';

describe('diagnostic masking', () => {
  it.each([
    '{"password":"SYNTHETIC_SECRET",',
    'SYNTHETIC_SECRET',
    '"SYNTHETIC_SECRET"',
    'null',
  ])('fails closed for unsupported configuration %s', (raw) => {
    expect(() => formatMaskedSingBoxConfig(raw)).toThrow();
  });

  it('masks nested credentials inside arrays', () => {
    expect(
      formatMaskedSingBoxConfig(
        '{"outbounds":[{"tls":{"password":"SYNTHETIC_SECRET"}}]}',
      ),
    ).not.toContain('SYNTHETIC_SECRET');
  });
  it('masks sensitive sing-box keys without mutating the original config', () => {
    const config = {
      outbounds: [
        {
          type: 'vless',
          tag: 'proxy',
          server: 'example.com',
          server_port: 443,
          uuid: 'client-id',
          tls: {
            enabled: true,
            server_name: 'example.com',
          },
        },
      ],
      route: {
        rules: [{ domain_suffix: ['example.org'], outbound: 'proxy' }],
      },
    };

    expect(maskSingBoxConfigValue(config)).toEqual({
      outbounds: [
        {
          type: 'vless',
          tag: 'proxy',
          server: 'MASKED',
          server_port: 'MASKED',
          uuid: 'MASKED',
          tls: {
            enabled: true,
            server_name: 'MASKED',
          },
        },
      ],
      route: {
        rules: [{ domain_suffix: 'MASKED', outbound: 'proxy' }],
      },
    });
    expect(config.outbounds[0].server).toBe('example.com');
  });

  it('formats masked sing-box config from a raw JSON string', () => {
    const masked = formatMaskedSingBoxConfig(
      '{"inbounds":[{"listen":"127.0.0.1","listen_port":2080}]}',
    );

    expect(masked).toContain('"listen": "MASKED"');
    expect(masked).toContain('"listen_port": "MASKED"');
  });

  it('masks remote URLs, private DNS paths, and provider tokens in sing-box exports', () => {
    const config = {
      route: {
        rule_set: [
          {
            type: 'remote',
            tag: 'rules',
            url: 'https://test-user:test-pass@lists.example/signed?key=synthetic-token',
          },
        ],
      },
      dns: { servers: [{ tag: 'dns-server', path: '/private-dns-profile' }] },
      endpoints: [
        {
          profile: { auth_token: 'auth-secret', license_key: 'license-secret' },
        },
      ],
    };

    expect(maskSingBoxConfigValue(config)).toEqual({
      route: { rule_set: [{ type: 'remote', tag: 'rules', url: 'MASKED' }] },
      dns: { servers: [{ tag: 'dns-server', path: 'MASKED' }] },
      endpoints: [{ profile: { auth_token: 'MASKED', license_key: 'MASKED' } }],
    });
  });

  it.each(['option', 'list'])(
    'masks remote list references in %s lines of the global export',
    (directive) => {
      for (const field of [
        'domain_ip_lists',
        'remote_domain_lists',
        'remote_subnet_lists',
        'rule_set',
        'rule_set_with_subnets',
      ]) {
        expect(
          maskGlobalCheckText(
            `\t${directive} ${field} 'https://lists.example/synthetic-token'`,
          ),
        ).toBe(`\t${directive} ${field} 'MASKED'`);
      }
    },
  );

  it('masks sensitive global check UCI values while keeping visible structure stable', () => {
    const raw = [
      "config section 'main'",
      "\toption proxy_string 'vless://secret@example.com:443'",
      "\toption hwid 'device-secret'",
      "\tlist domain 'example.com'",
      "\toption outbound_json '{",
      '  "server": "example.com",',
      "}'",
      "config interface 'lan'",
      "\toption ipaddr '192.168.1.1'",
      "\toption netmask '255.255.255.0'",
      "config interface 'wan'",
      "\toption username 'provider-user'",
      "\toption password 'provider-password'",
      "config subscription_url 'sub1'",
      "\toption url 'https://user:password@example.com/subscription?token=secret'",
      "config interface 'wireguard_wan'",
      "\toption private_key 'wireguard-private-secret'",
      '',
    ].join('\n');

    const masked = maskGlobalCheckText(raw);

    expect(masked.split('\n')).toHaveLength(raw.split('\n').length);
    expect(masked).not.toContain('vless://secret');
    expect(masked).not.toContain('device-secret');
    expect(masked).not.toContain('example.com",');
    expect(masked).not.toContain('192.168.1.1');
    expect(masked).not.toContain('provider-password');
    expect(masked).not.toContain('token=secret');
    expect(masked).not.toContain('wireguard-private-secret');
    expect(masked).toContain("option proxy_string 'MASKED'");
    expect(masked).toContain("option ipaddr 'MASKED'");
    expect(masked).toContain("option url 'MASKED'");
    expect(masked).toContain("option private_key 'MASKED'");
  });
});

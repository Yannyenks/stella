import { getBanIp, isLoopbackAddress } from './ban';

describe('getBanIp', () => {
  it.each(['127.0.0.1', '127.0.0.42', '::1', '::ffff:127.0.0.1'])(
    'never bans the shared local address %s (every account of the PC uses it)',
    (ip) => {
      const req = { ip, _isAgentTrigger: true };

      expect(getBanIp(req)).toBeUndefined();
      expect(req.ip).toBe(ip);
      expect(getBanIp({ ip, _isAgentTrigger: false })).toBeUndefined();
      expect(getBanIp({ ip })).toBeUndefined();
    },
  );

  it.each(['192.168.1.20', '8.8.8.8', '::ffff:10.0.0.5', '2001:db8::1'])('still bans the remote address %s', (ip) => {
    expect(getBanIp({ ip })).toBe(ip);
  });

  it('exempts a verified internal trigger even from a remote address', () => {
    expect(getBanIp({ ip: '192.168.1.20', _isAgentTrigger: true })).toBeUndefined();
  });

  it('does not trust internal transport headers without a verified identity', () => {
    const req = {
      ip: '192.168.1.20',
      headers: { 'x-lc-agent-trigger': '1', 'x-lc-response-worker': '1' },
    };

    expect(getBanIp(req)).toBe(req.ip);
  });

  it('preserves a missing IP address', () => {
    expect(getBanIp({ ip: undefined })).toBeUndefined();
  });
});

describe('isLoopbackAddress', () => {
  it('recognises loopback addresses only', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('128.0.0.1')).toBe(false);
    expect(isLoopbackAddress('127.example.com')).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
  });
});

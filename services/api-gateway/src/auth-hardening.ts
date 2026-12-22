import crypto from 'crypto';
import { Redis } from 'ioredis';

const IP_SCORE_TTL_SECONDS = 15 * 60;
const MAX_IP_SCORE = 10;

// Redis ADJUST is atomic, so concurrent requests cannot lose score updates.
export const ADJUST_IP_SCORE_SCRIPT = `
  local score = redis.call('INCRBY', KEYS[1], ARGV[1])
  redis.call('EXPIRE', KEYS[1], ARGV[2])
  return score
`;

export interface AuthHardening {
  getAuthIpScore(ip: string): Promise<number>;
  updateAuthIpScore(ip: string, delta?: number): Promise<number>;
  verifyWalletSignature(message: string, signature: string, publicKey: string): boolean;
  isLockedOut(ip: string): Promise<boolean>;
}

export function createAuthHardening(redis: Redis): AuthHardening {
  const keyForIp = (ip: string) => `auth:ip-score:${ip}`;

  return {
    async getAuthIpScore(ip) {
      const value = await redis.get(keyForIp(ip));
      return value ? Number(value) : 0;
    },
    async updateAuthIpScore(ip, delta = 1) {
      const value = await redis.eval(
        ADJUST_IP_SCORE_SCRIPT,
        1,
        keyForIp(ip),
        String(delta),
        String(IP_SCORE_TTL_SECONDS),
      );
      return Number(value);
    },
    isLockedOut: async (ip) => {
      const value = await redis.get(keyForIp(ip));
      return value !== null && Number(value) >= MAX_IP_SCORE;
    },
    verifyWalletSignature(message, signature, publicKey) {
      try {
        return crypto.verify(null, Buffer.from(message), publicKey, Buffer.from(signature, 'base64'));
      } catch {
        return false;
      }
    },
  };
}

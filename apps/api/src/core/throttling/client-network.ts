import { normalizeIp } from '@nestjs/throttler';

/**
 * What a counter by address counts, as the throttler's own guards do: an
 * IPv4 address, or the /64 network of an IPv6 one. A single customer holds
 * a whole IPv6 network, so a count per address would never add up.
 */
export const clientNetwork = (ip: string | undefined) => normalizeIp(ip ?? '');

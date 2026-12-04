import { z } from 'zod';
import { checkUrlShape } from './net/safe-fetch';

// ============================================================
// Input Validation Schemas (Zod)
// Used across all API routes for input sanitization
// ============================================================

/** Validate and normalize a URL */
export const urlSchema = z
    .string()
    .min(3, 'URL trop courte')
    .max(2048, 'URL trop longue')
    .transform((val) => {
        let url = val.trim();
        if (!url.startsWith('http://') && !url.startsWith('https://')) {
            url = 'https://' + url;
        }
        return url;
    })
    .refine((val) => {
        try {
            new URL(val);
            return true;
        } catch {
            return false;
        }
    }, 'URL invalide');

/** Validate email format */
export const emailSchema = z
    .string()
    .email('Format email invalide')
    .max(320, 'Email trop long')
    .transform((val) => val.trim().toLowerCase());

/** Validate OTP code (6 digits) */
export const otpCodeSchema = z
    .string()
    .regex(/^\d{4,6}$/, 'Code OTP invalide (4-6 chiffres)');

/**
 * Check if a URL is safe (not SSRF): scheme, literal IPs (any notation, IPv6 included)
 * and reserved names. A public-looking name that RESOLVES to a private address is stopped
 * by safeFetch() at connect time; this synchronous check cannot see DNS.
 */
export function isAllowedUrl(urlString: string): { allowed: boolean; reason?: string } {
    try {
        checkUrlShape(new URL(urlString));
        return { allowed: true };
    } catch (e) {
        return { allowed: false, reason: e instanceof Error ? e.message : 'URL malformee' };
    }
}

/** Validate chat request body */
export const chatRequestSchema = z.object({
    messages: z.array(z.object({
        role: z.enum(['user', 'assistant', 'system']),
        content: z.string().max(10000),
    })).min(1).max(100),
    targetUrl: z.string().optional(),
    targetEmail: z.string().optional(),
    analysisId: z.string().optional(),
});

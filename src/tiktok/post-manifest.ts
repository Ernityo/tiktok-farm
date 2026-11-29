import type { DeviceIdentity } from '@git-agni/phone-farm-core';

export interface PostManifest {
    device: DeviceIdentity;
    files: Array<{ path: string; name: string; mimeType: string }>;
    musicUrl?: string;
    caption?: string;
    account?: string;
    destination: 'draft' | 'publish';
}

/** Shown when a post asks for a sound: see the TODO in openComposer, src/tiktok/post.ts. */
export const SOUND_POSTING_UNSUPPORTED = "Posting with a sound isn't supported yet: the 'Use this sound' step needs the OCR rewrite (see TODO in src/tiktok/post.ts)";

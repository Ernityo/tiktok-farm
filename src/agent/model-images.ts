// The two images the model gets for a video, built from the full-resolution
// frame: the whole screen shrunk (fewer tokens) and the caption area at full
// resolution. Only the frame is kept in the run folder; the dataset row
// records these parameters, so the exact model input can be rebuilt from it
// (byte for byte with the same sharp/libvips, see `encoder`).

import sharp from 'sharp';

import type { PixelRect } from './evidence.js';

/** Area of the screen sent at full resolution as the caption image, as shares of the screen. */
export interface CaptionCrop { left: number; top: number; width: number; height: number }

export interface ModelImageParams {
    /** The whole frame, resized to this width (height kept in proportion), as JPEG. */
    screen: { resize: { width: number }; jpeg: { quality: number } };
    /** The caption area (frame pixels), resized down to at most this width, as JPEG. */
    caption: { crop: PixelRect; resize: { width: number; withoutEnlargement: true }; jpeg: { quality: number } };
    /** The encoder that made them: other versions give the same pixels give or take JPEG rounding. */
    encoder: { sharp: string; libvips: string };
}

export const CAPTION_CROP_WIDTH = 640;
export const CAPTION_CROP_QUALITY = 70;

/** The caption crop of a frame of this size, in frame pixels. */
export function captionRect(size: { width: number; height: number }, crop: CaptionCrop): PixelRect {
    return {
        x: Math.round(size.width * crop.left),
        y: Math.round(size.height * crop.top),
        width: Math.round(size.width * crop.width),
        height: Math.round(size.height * crop.height),
    };
}

export function modelImageParams(
    size: { width: number; height: number }, crop: CaptionCrop, screen: { width: number; quality: number },
): ModelImageParams {
    return {
        screen: { resize: { width: screen.width }, jpeg: { quality: screen.quality } },
        caption: { crop: captionRect(size, crop), resize: { width: CAPTION_CROP_WIDTH, withoutEnlargement: true }, jpeg: { quality: CAPTION_CROP_QUALITY } },
        encoder: { sharp: sharp.versions.sharp ?? 'unknown', libvips: sharp.versions.vips },
    };
}

/** The model's screen image and caption image, from the full frame. */
export async function buildModelImages(frame: Buffer, params: ModelImageParams): Promise<{ image: Buffer; captionImage: Buffer }> {
    const { crop } = params.caption;
    const [image, captionImage] = await Promise.all([
        sharp(frame).resize({ width: params.screen.resize.width }).jpeg({ quality: params.screen.jpeg.quality }).toBuffer(),
        sharp(frame)
            .extract({ left: crop.x, top: crop.y, width: crop.width, height: crop.height })
            .resize(params.caption.resize)
            .jpeg({ quality: params.caption.jpeg.quality })
            .toBuffer(),
    ]);
    return { image, captionImage };
}

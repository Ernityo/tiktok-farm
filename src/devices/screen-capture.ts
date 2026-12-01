// Small helpers for captured images: a capture can be a JPEG (MJPEG frame) or
// a PNG (lossless screenshot). The capture code itself is in eyes/.

/** 'jpg' or 'png', from the bytes: captures can be either. */
export function imageExtension(image: Buffer): 'jpg' | 'png' {
    return image[0] === 0xff && image[1] === 0xd8 ? 'jpg' : 'png';
}

export function imageMimeType(image: Buffer): 'image/jpeg' | 'image/png' {
    return imageExtension(image) === 'jpg' ? 'image/jpeg' : 'image/png';
}

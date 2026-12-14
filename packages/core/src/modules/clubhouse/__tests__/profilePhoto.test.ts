import { describe, expect, it } from 'vitest';
import {
  AVATAR_MAX,
  FULL_MAX,
  centerSquareCrop,
  fullImageRect,
  prepareProfilePhoto,
} from '../profilePhoto';

describe('centerSquareCrop', () => {
  it('takes the middle of a landscape image and caps the avatar size', () => {
    expect(centerSquareCrop(1920, 1080)).toEqual({
      sx: 420,
      sy: 0,
      sw: 1080,
      sh: 1080,
      outW: 1080,
      outH: 1080,
    });
    expect(centerSquareCrop(4032, 3024)).toMatchObject({
      sx: 504,
      sw: 3024,
      outW: AVATAR_MAX,
      outH: AVATAR_MAX,
    });
  });

  it('takes the middle of a portrait image', () => {
    expect(centerSquareCrop(600, 1000)).toMatchObject({ sx: 0, sy: 200, sw: 600, outW: 600 });
  });
});

describe('fullImageRect', () => {
  it('keeps the whole picture and its aspect, bounded on the longest edge', () => {
    expect(fullImageRect(3024, 4032)).toEqual({
      sx: 0,
      sy: 0,
      sw: 3024,
      sh: 4032,
      outW: 1536,
      outH: FULL_MAX,
    });
  });

  it('never upscales a small image', () => {
    expect(fullImageRect(200, 300)).toMatchObject({ outW: 200, outH: 300 });
  });
});

describe('prepareProfilePhoto', () => {
  it('refuses a file that is not an image before decoding it', async () => {
    await expect(prepareProfilePhoto(new Blob(['hello'], { type: 'text/plain' }))).rejects.toThrow(
      'Pick an image file',
    );
  });
});

use x11rb::protocol::xproto::{Format, ImageOrder};

pub(crate) fn decode_z_pixmap(
    format: Format,
    image_order: ImageOrder,
    depth: u8,
    masks: [u32; 3],
    width: u16,
    height: u16,
    data: &[u8],
) -> Option<Vec<u8>> {
    let bytes_per_pixel = usize::from(format.bits_per_pixel).div_ceil(8);
    let scanline_pad = usize::from(format.scanline_pad);
    if !matches!(bytes_per_pixel, 2..=4) || scanline_pad == 0 {
        return None;
    }

    let row_bits = usize::from(width).checked_mul(usize::from(format.bits_per_pixel))?;
    let stride_bits = row_bits.div_ceil(scanline_pad).checked_mul(scanline_pad)?;
    let stride = stride_bits / 8;
    if data.len() < stride.checked_mul(usize::from(height))? {
        return None;
    }

    let pixel_mask = if depth == 32 {
        u32::MAX
    } else {
        1u32.checked_shl(u32::from(depth))? - 1
    };
    let alpha_mask = if depth == 32 {
        pixel_mask & !(masks[0] | masks[1] | masks[2])
    } else {
        0
    };
    let mut rgba = Vec::with_capacity(usize::from(width) * usize::from(height) * 4);
    for y in 0..usize::from(height) {
        let row = &data[y * stride..(y + 1) * stride];
        for pixel in row.chunks_exact(bytes_per_pixel).take(usize::from(width)) {
            let mut value = 0u32;
            match image_order {
                ImageOrder::LSB_FIRST => {
                    for (shift, byte) in pixel.iter().enumerate() {
                        value |= u32::from(*byte) << (shift * 8);
                    }
                }
                ImageOrder::MSB_FIRST => {
                    for byte in pixel {
                        value = (value << 8) | u32::from(*byte);
                    }
                }
                _ => return None,
            }
            rgba.push(channel(value, masks[0]));
            rgba.push(channel(value, masks[1]));
            rgba.push(channel(value, masks[2]));
            rgba.push(if alpha_mask == 0 {
                255
            } else {
                channel(value, alpha_mask)
            });
        }
    }
    Some(rgba)
}

fn channel(pixel: u32, mask: u32) -> u8 {
    if mask == 0 {
        return 0;
    }
    let shift = mask.trailing_zeros();
    let maximum = mask >> shift;
    let value = (pixel & mask) >> shift;
    ((u64::from(value) * 255 + u64::from(maximum) / 2) / u64::from(maximum)) as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_little_endian_argb_pixmap() {
        let format = Format {
            depth: 32,
            bits_per_pixel: 32,
            scanline_pad: 32,
        };
        let bytes = [0x33, 0x22, 0x11, 0x80];
        let rgba = decode_z_pixmap(
            format,
            ImageOrder::LSB_FIRST,
            32,
            [0x00ff_0000, 0x0000_ff00, 0x0000_00ff],
            1,
            1,
            &bytes,
        )
        .unwrap();
        assert_eq!(rgba, [0x11, 0x22, 0x33, 0x80]);
    }

    #[test]
    fn decodes_big_endian_rgb565_pixmap() {
        let format = Format {
            depth: 16,
            bits_per_pixel: 16,
            scanline_pad: 16,
        };
        let rgba = decode_z_pixmap(
            format,
            ImageOrder::MSB_FIRST,
            16,
            [0xf800, 0x07e0, 0x001f],
            1,
            1,
            &[0xf8, 0x00],
        )
        .unwrap();
        assert_eq!(rgba, [255, 0, 0, 255]);
    }
}

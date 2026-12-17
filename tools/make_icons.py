"""Generate the extension's PNG icons without any image library.

Draws a rounded purple square with two white "subtitle" bars and a
down-arrow, at 16/32/48/128 px, into ../icons/.
"""
import os
import struct
import zlib


def png(width, height, rgba_rows):
    def chunk(tag, data):
        c = struct.pack('>I', len(data)) + tag + data
        return c + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = b''.join(b'\x00' + bytes(row) for row in rgba_rows)
    return (b'\x89PNG\r\n\x1a\n'
            + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 9))
            + chunk(b'IEND', b''))


def lerp(a, b, t):
    return a + (b - a) * t


def draw(size):
    rows = []
    r = size * 0.22  # corner radius
    for y in range(size):
        row = []
        for x in range(size):
            # Supersample 3x3 for soft edges.
            cov = 0.0
            inside_fg = 0.0
            for sy in range(3):
                for sx in range(3):
                    px = x + (sx + 0.5) / 3
                    py = y + (sy + 0.5) / 3
                    # rounded rect coverage
                    cx = min(max(px, r), size - r)
                    cy = min(max(py, r), size - r)
                    if (px - cx) ** 2 + (py - cy) ** 2 <= r * r:
                        cov += 1
                        # foreground shapes (in unit coordinates)
                        u, v = px / size, py / size
                        bar_h = 0.09
                        # two subtitle bars near the bottom
                        if 0.20 <= u <= 0.80 and 0.60 <= v <= 0.60 + bar_h:
                            inside_fg += 1
                        elif 0.30 <= u <= 0.70 and 0.76 <= v <= 0.76 + bar_h:
                            inside_fg += 1
                        # down arrow: shaft + head
                        elif 0.44 <= u <= 0.56 and 0.16 <= v <= 0.36:
                            inside_fg += 1
                        elif 0.30 <= v <= 0.50 and abs(u - 0.5) <= (0.50 - v) * 1.15:
                            inside_fg += 1
            cov /= 9
            inside_fg /= 9
            t = (x + y) / (2 * size)
            br, bg, bb = lerp(124, 159, t), lerp(92, 136, t), lerp(255, 255, t)
            fr, fg, fb = 255, 255, 255
            cr = lerp(br, fr, inside_fg)
            cg = lerp(bg, fg, inside_fg)
            cb = lerp(bb, fb, inside_fg)
            row += [int(cr), int(cg), int(cb), int(255 * cov)]
        rows.append(row)
    return png(size, size, rows)


def main():
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'icons')
    os.makedirs(out, exist_ok=True)
    for s in (16, 32, 48, 128):
        with open(os.path.join(out, f'icon{s}.png'), 'wb') as f:
            f.write(draw(s))
        print('wrote', os.path.join(out, f'icon{s}.png'))


if __name__ == '__main__':
    main()

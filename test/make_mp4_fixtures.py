"""Builds two tiny CMAF-style segments for the hook tests:
text_0001.m4s  - styp + moof + mdat holding a TTML document
video_0001.m4s - styp + moof + mdat holding random binary (must be ignored)
"""
import os
import struct


def box(kind, payload):
    return struct.pack('>I', 8 + len(payload)) + kind + payload


TTML = b'''<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xml:lang="de">
<body><div>
<p begin="00:00:10.000" end="00:00:12.000">Aus dem MP4</p>
<p begin="00:00:13.000" end="00:00:14.000">Zweite Zeile</p>
</div></body></tt>'''


def main():
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fixtures')
    styp = box(b'styp', b'msdh\x00\x00\x00\x00msdhmsix')
    moof = box(b'moof', box(b'mfhd', b'\x00' * 8) + box(b'traf', box(b'tfhd', b'\x00' * 12)))
    with open(os.path.join(out, 'text_0001.m4s'), 'wb') as f:
        f.write(styp + moof + box(b'mdat', TTML))
    with open(os.path.join(out, 'video_0001.m4s'), 'wb') as f:
        f.write(styp + moof + box(b'mdat', bytes((i * 37) % 256 for i in range(200000))))
    print('ok')


if __name__ == '__main__':
    main()

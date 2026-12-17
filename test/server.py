"""Static test server with one Prime Video quirk emulated.

Serves the extension folder like http.server, accepts POST like GET, and
answers any GetPlaybackResources request whose query asks for
CatalogMetadata with test/fixtures/GetPlaybackResources_meta.json, the way
Amazon's endpoint returns the catalogue entry only when asked for it.

usage: python test/server.py [port] [directory]
"""
import os
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer


class Handler(SimpleHTTPRequestHandler):
    def translate_path(self, path):
        if 'GetPlaybackResources' in path and 'CatalogMetadata' in path:
            return os.path.join(self.directory, 'test', 'fixtures', 'GetPlaybackResources_meta.json')
        return super().translate_path(path)

    def do_POST(self):
        length = int(self.headers.get('Content-Length') or 0)
        if length:
            self.rfile.read(length)
        return self.do_GET()

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def log_message(self, fmt, *args):
        sys.stderr.write('%s\n' % (fmt % args))


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    directory = os.path.abspath(sys.argv[2]) if len(sys.argv) > 2 else os.getcwd()
    httpd = ThreadingHTTPServer(('127.0.0.1', port), partial(Handler, directory=directory))
    print('serving', directory, 'on', port, flush=True)
    httpd.serve_forever()


if __name__ == '__main__':
    main()

"""Static server for CityFlight (no build step needed).

    flycity_venv\\Scripts\\python web\\serve.py          -> http://127.0.0.1:8765
    flycity_venv\\Scripts\\python web\\serve.py 9000 --no-browser
    flycity_venv\\Scripts\\python web\\serve.py --lan    -> also reachable from a phone on the same Wi-Fi
"""
# Why do we need a server at all? Browsers refuse to load JavaScript modules
# and data files from file:// URLs for security reasons, so the page must be
# served over http://. Python's standard library already contains a simple
# web server; this file only configures it a little.
import http.server
import os
import socket
import sys
import webbrowser

# The folder containing this file (web/): every URL is looked up inside it.
ROOT = os.path.dirname(os.path.abspath(__file__))


# A "handler" answers one browser request. SimpleHTTPRequestHandler already
# knows how to send files from a folder; we subclass it (inherit its
# behaviour) and override only what we want to change.
class Handler(http.server.SimpleHTTPRequestHandler):
    # Windows registry often maps .js to text/plain, which breaks ES modules.
    # The ** operator copies the default mapping, then our entries override it. MIME type = how the browser should interpret a file.
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json",
        ".gz": "application/octet-stream", ".bin": "application/octet-stream",
        ".woff2": "font/woff2", ".jpg": "image/jpeg", ".png": "image/png", ".html": "text/html",
    }

    # Serve files from web/ whatever folder the server was started from.
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    # Tell the browser not to cache files, so a rebuilt city or an edited .js file shows up after a simple reload.
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    # Only print errors (status 4xx/5xx) instead of one line for every file the page loads.
    def log_message(self, fmt, *args):
        if args and str(args[1]).startswith(("4", "5")):
            super().log_message(fmt, *args)


# Read the optional port number from the command line, start the server and open the browser.
def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    port = int(args[0]) if args else 8766  # (the first CityFlight version uses 8765: both can run at once)
    url = f"http://127.0.0.1:{port}/"
    # 127.0.0.1 = "this computer only": other machines on the network can't connect.
    # --lan listens on every network interface (0.0.0.0), so a phone on the same
    # Wi-Fi can open the app, e.g. to test the touch controls.
    lan = "--lan" in sys.argv
    # ThreadingHTTPServer answers several requests in parallel (the page loads
    # many files at once). The `with` block closes the server cleanly at the end.
    with http.server.ThreadingHTTPServer(("0.0.0.0" if lan else "127.0.0.1", port), Handler) as srv:
        print(f"CityFlight running at {url}  (Ctrl+C to stop)", flush=True)
        if lan:
            # This computer's address on the local network. "Connecting" a UDP
            # socket sends nothing: it only makes the system pick the network card.
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                s.connect(("10.255.255.255", 1))
                ip = s.getsockname()[0]
            print(f"On a phone on the same Wi-Fi: http://{ip}:{port}/", flush=True)
        if "--no-browser" not in sys.argv:
            webbrowser.open(url)
        try:
            srv.serve_forever()
        # Ctrl+C raises KeyboardInterrupt: we catch it to exit quietly instead of printing an error.
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()

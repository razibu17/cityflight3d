# CityFlight 3D (swissBUILDINGS3D version)

Free-roam 3D flights over Swiss cities, built from OpenStreetMap and swisstopo data.

**Try it online: [cityflight3d.oschafer.com](https://cityflight3d.oschafer.com)** (all 15 cities, nothing to install; a desktop browser with a mouse works best).

**This is the second version of CityFlight.** The first version (folder `cityflight`) guesses building heights and roof shapes from OpenStreetMap. This version uses **swissBUILDINGS3D 3.0** from swisstopo instead: a measured 3D model of every Swiss building with real heights, roof shapes, overhangs and dormers. Everything else (terrain, water, trees, roads, labels, sky) works as in the first version.

How the buildings work:
- **Far from the camera,** each building is a light box with a generated roof, but with its real footprint and its real eave and ridge heights.
- **Near the camera (about 1.3 km),** the real swissBUILDINGS3D shapes are loaded piece by piece (500 m chunks) as you fly, and unloaded again when you leave. See `web/src/world/detailed.js` and `tools/sb3d.py`.
- **Landmarks** that a box would turn into a big wrong block always show their real shape, at every distance. An example is Valère in Sion: the whole castle on its hill is one building in swissBUILDINGS3D. `box_gap()` in `tools/sb3d.py` finds them automatically.
- **Roof colours:** near the camera each real roof piece is coloured by its slope: tiles on pitched pieces, a flat-roof grey on terraces and flat tops. A whole old-town block can be one swissBUILDINGS3D building, so slate is only chosen for houses.
- **Gaps in swissBUILDINGS3D are filled in:** walls are added under roofs that have none (`fill_walls()`), and flat roofs are added on walls that have none (`fill_roofs()`).
- The tiles are from different survey years (2015–2025, depending on the area), so very recent buildings may be missing. Colours and facade styles are not in swissBUILDINGS3D; they still come from OpenStreetMap or are chosen at random.
The visual style takes its cue from beben.ch: stylised buildings with plaster facades and terracotta roofs, warm low sun, soft shadows, haze and landmark labels.

Cities, picked at start-up:
- **Lausanne:** the whole commune, from Ouchy up to Vernand, Montheron and Chalet-à-Gobet, plus Epalinges.
- **Genève:** with Carouge, Lancy, Cologny and Le Grand-Saconnex.
- **Zürich:** from Wollishofen to Oerlikon, with Altstetten, Witikon and the Uetliberg.
- **Basel:** with Kleinbasel and Riehen.
- **Bern:** the old town.
- **St-Aubin (FR):** the whole commune, with Les Friques, Villars-le-Grand, Domdidier and Avenches, down to the shore of Lake Murten.
- **Lugano:** the centre and the lake, from Paradiso and Monte San Salvatore to Cassarate, Castagnola and Monte Brè.
- **Neuchâtel:** the old town with the Collégiale and the château, from Serrières to La Coudre, up towards Chaumont.
- **Sion:** the old town with Valère and Tourbillon, and the Rhône plain.
- **Luzern:** the old town, the Reuss and the lake, with Kriens, Littau and Emmenbrücke.
- **Winterthur:** with Töss, Wülflingen, Oberwinterthur and Seen.
- **St. Gallen:** the abbey district and the old town, from Winkeln and Bruggen to Neudorf.
- **Biel/Bienne:** the old town and the end of the lake, with Nidau, Bözingen and Mett.
- **Fribourg:** the old town above the Sarine with the cathedral and its bridges, from Villars-sur-Glâne and Givisiez to Marly.
- **Schaffhausen:** the old town with the Munot and the Rhine, with Feuerthalen, Neuhausen and the Rhine Falls.

The code is written to be read and learned from: every file starts with an explanation, and the comments explain the *why* as well as the *what*. See [A tour of the code](#a-tour-of-the-code) below.

---

## Getting started (from a fresh clone)

The repository holds the code but not the generated city data: about 400 MB, rebuilt by the Python pipeline.

**The easy way:** install Python 3.12 or newer (python.org, tick "Add python.exe to PATH"), then double-click **`setup.bat`**. It does steps 1 to 3 below for you: it asks whether you want the big national building file, then builds all 15 cities. If it is interrupted, run it again: finished steps are skipped. Then start the app with `run.bat`.

The same steps by hand, on Windows:

**1. Python environment** (Python 3.12 or newer):

```bat
cd cityflight3d
python -m venv cityflight3d_venv
cityflight3d_venv\Scripts\python -m pip install -r tools\requirements.txt
```

A *virtual environment* (venv) is a private copy of Python for this project, so its libraries don't interfere with other projects.

**2. OpenStreetMap data for Switzerland.** This is a one-time download of 550 MB; the extraction takes about 3 minutes and needs about 3 GB of RAM:

```bat
mkdir tools\cache\pbf
curl -L -o tools\cache\pbf\switzerland-latest.osm.pbf https://download.geofabrik.de/europe/switzerland-latest.osm.pbf
cityflight3d_venv\Scripts\python tools\extract_osm.py
```

**3. Build one city, or all 15.** The terrain and swissBUILDINGS3D tiles are downloaded automatically: about 200 MB for Bern or Genève, up to 1 GB for Zürich. Building takes from about 2 minutes for Bern to about 17 minutes for Zürich, one city after the other:

```bat
cityflight3d_venv\Scripts\python tools\build_city.py bern
cityflight3d_venv\Scripts\python tools\build_city.py all
```

On a computer with a lot of memory, `--parallel` builds several cities at the same time. Each city then writes its messages to `tools\cache\build_<city>.log`. Without a number, it starts as many builds as the free memory allows (16 GB each, at most one per two processor cores); `--parallel 3` sets the number yourself. With 128 GB of memory, all 15 cities take about 30 minutes instead of 1 h 30 (Zürich, the longest, sets the pace):

```bat
cityflight3d_venv\Scripts\python tools\build_city.py all --parallel
cityflight3d_venv\Scripts\python tools\build_city.py fribourg schaffhausen --parallel 2
```

**Optional: newest buildings everywhere.** By default, `build_city.py` downloads the swissBUILDINGS3D map-sheet tiles. They were surveyed between 2015 and 2025 depending on the area, so recent buildings can be missing. Instead, you can download the national 2026 file once: 14 GB, unpacking to about 31 GB, so you need about 45 GB of free space. Once it is unpacked in `tools/cache/sb3d_national/`, every build uses it automatically:

```bat
mkdir tools\cache\sb3d_national
curl -L -o tools\cache\sb3d_national\sb3d_2026.gdb.zip https://data.geo.admin.ch/ch.swisstopo.swissbuildings3d_3_0/swissbuildings3d_3_0_2026/swissbuildings3d_3_0_2026_2056_5728.gdb.zip
cd tools\cache\sb3d_national
tar -xf sb3d_2026.gdb.zip
del sb3d_2026.gdb.zip
```

**4. Run:**

```bat
run.bat
```

`run.bat` starts a small local web server (`web\serve.py`) and opens http://127.0.0.1:8766/ (the first version uses port 8765, so both can run at the same time). You need a recent Chrome, Edge or Firefox with WebGL2. You don't need Node.js: three.js (r170) is included in `web/vendor/three`.

To try the app on a phone or tablet on the same Wi-Fi, start it with `run.bat --lan`: it prints the address to open on the phone (for example `http://192.168.1.20:8766/`). Windows may ask whether Python may accept connections on the private network: allow it.

Downloads are cached in `tools/cache/`, so rebuilding a city after changing the code is fast. The swissBUILDINGS3D pieces of each city are kept there too (`tools/cache/sb3d_pieces/`): the first build of a city reads them from the database (about 12 minutes with the national file), and later builds take seconds for this step. You can delete that folder at any time; it is rebuilt when needed. To refresh the map data, download a newer `.pbf` and run `extract_osm.py` again.

If you skip step 2, `build_city.py` falls back to querying the public Overpass servers in small tiles. This works but is slow, and they are often overloaded.

---

**Freeing disk space.** The downloads in `tools\cache` take about 36 GB once all 15 cities are built. Once the cities are built, `clean.bat` deletes them; the app still runs and can still be uploaded. Building a city again downloads what it needs.

## Publishing on a web server (nginx or Apache)

Once the city data is built, the app is a **static website**: the browser does all the work, and the server only sends files. So the server needs a web server (**nginx** or **Apache**) and nothing else: no Python, no database, no Node.js. The data is prepared on your own computer, then uploaded.

**1. On the server** (Debian/Ubuntu):

```bash
sudo apt install nginx
sudo apt install certbot python3-certbot-nginx    # optional, for HTTPS (recommended)
sudo mkdir -p /var/www/cityflight3d
sudo chown $USER /var/www/cityflight3d            # so you can upload without sudo
```

**2. The nginx configuration**, e.g. in `/etc/nginx/sites-available/cityflight3d`:

```nginx
server {
    listen 80;
    server_name cityflight.example.ch;      # your domain
    root /var/www/cityflight3d;
    index index.html;

    # IMPORTANT: the .gz files are unpacked by the app itself (DecompressionStream).
    # nginx must send them as plain bytes, never with "Content-Encoding: gzip",
    # otherwise the browser unpacks them first and the city fails to load.
    location ~ \.gz$ {
        types { }                            # forget the usual types for this location
        default_type application/octet-stream;
        gzip off;
        expires 7d;                          # browsers may keep the city data for a week
    }

    # The code is small and changes when you update it: browsers always check it.
    location ~ \.(js|html)$ {
        add_header Cache-Control "no-cache";
    }

    gzip on;                                 # compress JSON and JS on the fly (not the .gz files)
    gzip_types application/json application/javascript text/javascript;
}
```

Enable it, check it, and add HTTPS:

```bash
sudo ln -s /etc/nginx/sites-available/cityflight3d /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d cityflight.example.ch
```

**3. Upload from your computer with `deploy.bat`.** The first time you run it, it creates `deploy_settings.bat`. Write your server's address (`user@address`, as for `ssh`) and folder in it. That file stays on your computer: it's in `.gitignore`.

```bat
deploy.bat              everything: the code and all cities (about 400 MB)
deploy.bat code         only the code, after changing web\src (about 15 MB)
deploy.bat lausanne     only one city, after rebuilding it
```

`deploy.bat` uses `ssh` and `scp`, which are built into Windows 10/11. After every upload it runs `chmod -R a+rX` on the server folder, so the web server may read the files and open the folders. It uploads only `web\index.html`, `web\.htaccess`, `web\src`, `web\vendor`, `web\assets` and `web\data`. It never uploads `tools`, the venv, the download cache (tens of GB) or `serve.py`. Before uploading, it deletes on the server what a new build replaces completely: the building chunks of every city (`data/*/b3d`) for a full upload, or the whole city folder for `deploy.bat <city>`. Otherwise chunks a new build no longer has would stay there, because `scp` never deletes files. All paths in the app are relative, so it also works in a subfolder (`https://example.ch/cityflight3d/`).

To avoid typing your password for every step, set up an SSH key once:

```bat
ssh-keygen -t ed25519
type %USERPROFILE%\.ssh\id_ed25519.pub | ssh user@example.ch "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"
```

**Apache (e.g. shared hosting) instead of nginx:** skip steps 1 and 2. `web/.htaccess` (uploaded by `deploy.bat`) makes Apache send the `.gz` data files unchanged and `.js` files with the right type. Your hosting must allow `.htaccess` files (`AllowOverride`), which almost all do.

**Things to know:**
- **"403 Forbidden ... unable to read htaccess file":** the web server isn't allowed to open the folders. `deploy.bat` fixes it after each upload; by hand: `ssh user@server "chmod -R a+rX /path/to/cityflight3d"`.
- **If a city doesn't load:** open the browser console (F12). An error while reading `buildings.json.gz` almost always means the server added `Content-Encoding: gzip` (nginx: see the `.gz` block above; Apache: check that `.htaccess` was uploaded).
- **Traffic:** each visitor downloads the city they choose, from 13 MB (Neuchâtel) to 80 MB (Zürich) at most. Only 4 to 35 MB is needed to start; the detailed buildings are loaded while flying.
- **Licences:** OpenStreetMap data (ODbL) and swisstopo open data may be published, as long as the credit line shown in the app stays visible.

---

## A tour of the code

```
cityflight/
├── setup.bat                 one-time setup: environment, downloads, build all cities
├── run.bat                   start the web server (on your computer)
├── deploy.bat                upload the app to your own web server (see "Publishing")
├── clean.bat                 free disk space: delete the download cache (about 36 GB)
├── tools/                    PYTHON: runs once per city, on your computer
│   ├── sb3d.py               swissBUILDINGS3D: download, read, far boxes + near meshes
│   ├── wkb3d.py              reads the 3D geometries of the FileGDB files
│   ├── gwr.py                floor counts from the federal building register
│   ├── cadastre.py           up-to-date building outlines from the cadastral survey
│   ├── cities.json           the cities: name, area (GPS box), start camera
│   ├── extract_osm.py        cuts the cities out of the Swiss OSM file
│   ├── build_city.py         THE PIPELINE: terrain, buildings, roofs, water, trees,
│   │                         bridges, labels -> files in web/data/<city>/
│   └── requirements.txt      Python libraries to install
└── web/                      JAVASCRIPT: runs in the browser
    ├── index.html            the page: styles, menu, panels (HUD)
    ├── serve.py              tiny local web server
    ├── assets/               font + water normal map
    ├── vendor/three/         the three.js 3D library (not our code)
    ├── data/<city>/          generated by build_city.py (not in git)
    └── src/
        ├── main.js           entry point: renderer, loading, frame loop
        ├── data.js           downloading files, height grid
        ├── controls/flight.js   camera movement (keyboard, mouse, fly-to)
        ├── ui/labels.js      floating landmark names
        ├── fx/sky.js         sky colours, sun position and clouds by time of day
        ├── fx/haze.js        distance haze (custom fog shader)
        ├── fx/farshadow.js   sun shadows for the whole city (baked on the GPU)
        ├── fx/reflection.js  the city mirrored in the lake (High quality)
        └── world/
            ├── terrain.js    ground meshes (city + far horizon)
            ├── buildings.js  walls and roofs (far boxes), facade styles, wall ambient occlusion
            ├── detailed.js   real 3D buildings streamed near the camera
            ├── textures.js   facade atlas, ground detail and noise textures drawn with a canvas
            ├── trees.js      instanced trees: 4 species, soft crown lighting, leaf clumps, wind
            ├── water.js      animated water shader (rivers flow!)
            ├── fountain.js   particle jet (Geneva's Jet d'eau)
            ├── roads.js      sharp roads near the camera (render-to-texture)
            ├── lamps.js      street lamps and pools of light at night
            ├── movers.js     cars, trams, buses, pedestrians and boats
            ├── vines.js      rows of vines on the vineyards
            └── bridges.js    bridge decks
```

**Suggested reading order:**
1. `tools/cities.json`, then the start of `tools/build_city.py`. Its header lists all the sections. Then read the `build()` function: it is the recipe, and each step calls one of the functions above it.
2. `web/index.html`, then `web/src/main.js`, especially `loadCity()` and `frame()`.
3. One "world" module at a time. `terrain.js` is the simplest; `water.js` and `fountain.js` introduce shaders (GLSL programs that run on the graphics card).

**Key ideas you will meet:**
- **Coordinates:** GPS degrees are converted to Swiss LV95 metres, then made relative to the city centre. In the browser, *x* points east, *y* up and *z* south (z = −north).
- **Grids:** height maps are 2D arrays with one value every 4 m. numpy handles whole arrays at once instead of looping over cells in Python.
- **Meshes:** everything visible is made of triangles. Many buildings are merged into one mesh per 500 m chunk, because few big draw calls are much faster than many small ones.
- **Shaders:** small programs written in GLSL. The vertex shader places each point and the fragment shader colours each pixel. They animate the water, the fountain, the haze and the roof tiles.
- **Caching:** every download is saved in `tools/cache/`, so repeated builds are fast and polite to the servers.

**Exercises to try:**
- Add a city: copy an entry in `tools/cities.json`, change the box and start camera, add it to `CITIES` in `web/src/main.js`, then build it.
- Change the roof colours (`TERRACOTTA` in `build_city.py`) or the haze strength (`HAZE_DENSITY` in `fx/haze.js`).
- Make the night start earlier: look at `sunPosition()` in `fx/sky.js`.
- Show more labels on screen: look for `shown < 16` in `ui/labels.js`.
- Debug from the browser console (press F12): `__cf.setTime(20)`, `__cf.info()`, `__cf.camera.position`.

---

## What the pipeline does

- **Terrain:** swissALTI3D 2 m tiles via the swisstopo STAC API, resampled to 4 m. Rivers and lakes are carved and get their own water surface. Big cities draw the whole terrain with 12 m triangles (to keep the vertex count down) plus a 4 m patch of 1.3 km around the camera that moves along with you, so roads in cuttings keep clean edges (`finePatch()` in `web/src/world/terrain.js`).
- **Ponds and pools:** small water areas (under 3000 m², not part of a river or lake) are drawn from their exact outline with a calm surface and a stone rim, instead of on the 4 m water grid (`find_basins()` in `tools/build_city.py`).
- **Animated water:** each water vertex gets a current taken from the nearest OSM `waterway=river|canal|stream` line, which OSM draws downstream. Rivers advect ripples and foam streaks along that current with a flow-map shader. Lakes get wind ripples, sun glitter and waves lapping on the shore.
- **Water jets:** OSM `fountain=jet_water` nodes with a `height` (Geneva's 140 m Jet d'eau) become a GPU particle fountain: a rising column, a mist plume blown downwind and a splash on the lake. It is floodlit at night.
- **OSM:** buildings and building parts (height, levels, roof shape and colours), land use, water, roads, rails, trees, bridges and named landmarks.
- **Roofs:** hipped and pyramidal roofs come from a polygon inset ("straight-skeleton-like"); rectangular houses often get gabled roofs. Pitched roofs have eaves with an underside, plus dormers and chimneys. Flat roofs, used for large or modern buildings, get a parapet.
- **Facades:** each building gets one of 5 facade styles (old town, classic, modern, office glass, industrial) from its OSM type and size.
- **Ground detail:** `ground_detail.jpg` says where grass, paving or forest floor is. Near the camera, small detail textures are blended in with those weights.
- **Shorelines:** the water outline is measured more finely than the 4 m grid, and the banks are shaped from it, so they no longer look like stairs.
- **Bridges:** OSM bridge outlines (`man_made=bridge`) become one deck over the whole outline. The deck height is fitted to the banks, with parapets and piers. Bridge ways without an outline get a deck along the line.
- **Horizon:** a 80×80 km low-res terrain from AWS Terrain Tiles. In the browser, height-dependent haze (`web/src/fx/haze.js`) fades distant blocks into the horizon colour.
- **Trams and buses** follow their real lines: the OSM route relations (one per line and direction) are chained into continuous lines (`export_transit()` in `tools/build_city.py`, file `transit.bin.gz`). A tram is 4 sections and a bus 2, each placed on the line, so they bend around corners. On bridges they drive on the deck: `transit.bin.gz` stores the deck height for those points. Tram and bus colours can be set per city in `tools/cities.json` (`tramColour`, `busColour`).
- **Vineyards** get 3D rows of vines, 1.8 m apart, planted in the browser (`web/src/world/vines.js`). `export_vineyards()` cuts out buildings and roads and picks the row direction from the slope: along the contour lines on steep terraces (Lavaux), down the slope elsewhere.
- **Fields** (`landuse=farmland`) are painted one by one, each with its own crop colour and tractor stripes along its longest side (`paint_field()` in `tools/build_city.py`).
- **Roads:** painted into the ground image for the distance. Every road centre line is also exported (`roads.bin.gz`) together with a road-free ground image (`ground_base.jpg`). Near the camera, the browser draws the roads crisply, with kerbs, dashed centre lines and rails, into two textures that follow you (about 0.3 m per pixel within 600 m and 1.2 m within 2.4 km).
- **How recent is it?** swissBUILDINGS3D is published every year, but each building is only as recent as the aerial images it was measured from (in St-Aubin: 2023 for most, 2016 for a quarter). Buildings built since then come from the **cadastral survey** (`tools/cadastre.py`, geodienste.ch), which the communes keep up to date. It is free for most cantons, but the service returns no buildings for Lausanne, Neuchâtel and Luzern: there the newest buildings come from OSM only. The city cards in the start menu show the date of every source.
- **Floor counts:** buildings that only exist in OSM (newer than the swisstopo survey) take their number of floors from the federal building register (GWR, `tools/gwr.py`). It is downloaded once per canton from the Federal Statistical Office (cantons listed under `"gwr"` in `tools/cities.json`). A measured OSM `height` still wins.
- **Output:** compact files in `web/data/<city>/`. Every file is gzip-compressed and unpacked by the browser (`DecompressionStream`). Height grids are stored as differences between neighbouring cells, the surface grid as "surface minus terrain", trees as 6 bytes each, and the near-view building meshes with shared corners, 1 cm integer positions and "byte planes" (`pack_chunk()` in `tools/sb3d.py`). Together this halves the download.

## Controls

| Key | Action |
|---|---|
| Click | capture mouse, look around (Esc releases) |
| W A S D (Z Q S D on AZERTY) | fly |
| Space / E, C / Q | up / down |
| Shift | boost · mouse wheel = base speed |
| O | orbit mode (drag to rotate, wheel to zoom) |
| R | back to the start view |
| T / G | time of day ± 15 min |
| L | labels on/off |
| Click a label, or use the *Landmark* list | fly to it |

The Quality setting goes from Low (no shadows, no post-processing, real 3D buildings and detailed trees in a smaller circle) through Medium (shadows + bloom) to High, which adds ambient occlusion and the city's reflection in the lake. High is meant for strong graphics cards: in my tests it ran at 30–40 fps in the big lake cities, against 60 fps in Medium.

The first visit picks the quality from the device: Low on phones, tablets and integrated graphics (Intel, phone GPUs), Medium otherwise. If the frame rate stays under 25 fps, the app first draws fewer pixels, then goes down one level (a message says so). A level chosen in the menu is remembered and never lowered automatically.

On a touch screen (phones, tablets), Flight uses an on-screen joystick: push the disk to fly, drag elsewhere to look around, pinch to go up or down. To keep the frame rate up, phones see at most 3 km (the haze closes in) and stay below 400 m above the ground. The Earth navigation is also available in Settings: drag to move the map, pinch to zoom, twist to turn, two fingers up or down to tilt, double tap to zoom in. The compass in the bottom right corner turns the view back to north up, looking straight down (U key with a keyboard).

The Clouds slider sets the cloud cover. At night, street lamps light up the streets and windows light up at random.

## Licence

The CityFlight 3D source code is free to use, change and share under the **MIT licence** (see [`LICENSE`](LICENSE)): you only have to keep the copyright and licence notice. The third-party code and the map data below keep their own licences.

## Data attribution and third-party code

- Map data © OpenStreetMap contributors (ODbL) · terrain and buildings © swisstopo (swissALTI3D, swissBUILDINGS3D 3.0, free geodata) · Terrain Tiles (Mapzen / AWS Open Data).
- Floor counts and building classes: federal register of buildings and dwellings (GWR), Federal Statistical Office · newer building outlines: cadastral survey, via geodienste.ch.
- [three.js](https://threejs.org) r170, MIT licence (`web/vendor/three/LICENSE`). `web/assets/waternormals.jpg` comes from the three.js examples.
- Barlow Condensed font, SIL Open Font License.

# Plan: Integrar descarga DRM en Udeler-Reborn (sidecar Python)

> **Estado:** spike pasos 1–5 completos (sidecar + `spawn` + config/UI + progreso + empaquetado bundled). La app corre el motor como `.exe` (sin Python/Docker) con ffmpeg/ffprobe/aria2c/yt-dlp empaquetados. Queue: con `drm_sidecar.enabled` la cola ya incluye lectures DRM (commit `6e204ca`).
> **Fecha:** 2026-12-05
> **Repos involucrados:**
> - UI / producto: `BenjaMolina/Udeler-Reborn` (branch `custom`) — Electron + TypeScript.
> - Motor DRM reusado: `Ordico/udemy-downloader` — Python + `pywidevine` + `ffmpeg` + `yt-dlp`.

---

## 1. Contexto y problema

Udeler-Reborn descarga cursos de Udemy con una UI buena (biblioteca, búsqueda, cola, progreso), pero **no soporta contenido DRM/Widevine**. En lectures DRM escribe el **manifiesto DASH (`<MPD>` XML)** como si fuera el video, produciendo archivos de ~8–9 KB con extensión `.mov` que no reproducen.

Evidencia: `download.ts` lanza `'No download URL found for this asset. It might be DRM protected.'` y la cola saltea lectures DRM. El archivo descargado empieza con `<?xml ... <MPD ... mediaPresentationDuration="PT9M17.267S">` (manifiesto, no video).

El `udemy-downloader` de Python **sí** desencripta DRM: descarga tracks cifrados, obtiene la key (keyfile o `pywidevine` con device `.wvd`) y desencripta + muxea con `ffmpeg -decryption_key`.

## 2. Decisión de arquitectura

**No portar el DRM a TypeScript.** Extender Udeler-Reborn para que, **solo en lectures DRM**, invoque el motor Python como **sidecar** (subproceso).

Razones:
- Reutiliza dos sistemas ya probados (UI Electron + DRM Python) en vez de reconstruir uno.
- La complejidad real (CDM Widevine, PSSH, `ffmpeg`) ya está resuelta en Python.
- El motor de cola/progreso/cancel de Udeler ya existe; solo hay que alimentarlo.
- En fase 2, el sidecar se empaqueta como `.exe` con PyInstaller → el usuario final **no** necesita Python instalado.

## 3. Flujo

```
Electron (download.ts)
   │  detecta DRM (course_is_drmed / media_sources / sin download_urls.Video)
   ▼
spawn  python drm_sidecar ...   (cwd = config dir con keyfile.json + devices/)
   │     1. baja tracks cifrados (yt-dlp)        ── reusa handle_segments
   │     2. saca PSSH/KID                         ── reusa extract_pssh
   │     3. obtiene key (keyfile o .wvd CDM)      ── reusa load_keys + pywidevine
   │     4. ffmpeg -decryption_key → mux          ── reusa mux_process
   ▼
escribe  <targetDir>/<cleanLecture>.mov   (contiene "[ID_<lectureId>]")
   │     + líneas PROGRESS:{json} por stdout
   ▼
Electron → send('download-progress', …) → cola/UI → Library lo detecta
```

## 4. Piezas de implementación

### 4.1 Sidecar Python (cirugía mínima)

El `main()` actual procesa **todo el curso**. Agregar dos flags para invocar **un lecture**:

- `--lecture-id <id>` → filtra `parsed_data` a ese lecture y procesa solo ese.
- `--filename <nombre>` → controla el nombre exacto de salida.

Con eso se reusa `process_lecture()` → `handle_segments()` → `mux_process()` sin reescribir DRM (~30–50 líneas nuevas).

**Gotchas verificados:**
- `home_dir = Path(os.getcwd())` (`Udemy.py:119`). `keyfile.json` y `devices/*.wvd` se resuelven **relativos al CWD del subproceso**. El sidecar **debe** spawnearse con `cwd` = carpeta de config que contenga `keyfile.json` y `devices/<nombre>.wvd`.
- `--device` es un **nombre**, no un path: resuelve `devices/<nombre>.wvd` (`Udemy.py:175`).

**Contrato sugerido:**

```
python drm_sidecar.py \
  --course-url "https://www.udemy.com/course/..." \
  --lecture-id 53851893 \
  --out "C:\Users\...\Downloads\Udeler\Master Salesforce...\01 - Salesforce..." \
  --filename "01 - What is Salesforce (10m) [ID_53851893].mov" \
  --device miDevice
# cwd = .../python-home   (contiene keyfile.json + devices/miDevice.wvd)
# env: UDEMY_TOKEN=<bearer>
```

Salida por stdout: `PROGRESS:{"phase":"segments","pct":42}`, `PROGRESS:{"phase":"license"}`, `PROGRESS:{"phase":"muxing","pct":90}`, etc.

### 4.2 `download.ts` (el enganche)

Hechos confirmados:
- Nombre final armado en `processDownload` (`download.ts:370`) como `<NN> - <título> (Xm) [ID_<id>]`, dentro de `targetDir = resolveChapterDir(...)` (`download.ts:373`).
- El scanner de Library matchea por regex `\[ID_(\d+)\]\.[^.]+$` (`download.ts:809`). **El archivo DEBE terminar en `[ID_<lectureId>].<ext>`** para aparecer.
- Ya existe el canal `webContents.send('download-progress', …)` (`download.ts:662`).

Cambios:
1. Antes del path actual de `download_urls`, si el asset es DRM → rama `downloadDrmLecture()`.
2. `spawn(pythonExe, args, { cwd: configDir, env: {...process.env, UDEMY_TOKEN: token} })`.
3. Parsear `PROGRESS:` de stdout → emitir por el canal existente (misma forma que ya usa la UI).
4. Cancel/pausa → matar el child process (la cola ya tiene esas acciones).
5. Al terminar, verificar que existe `[ID_<id>].<ext>` en `targetDir` → éxito; si no → panel de fallidos/retry ya existente.

> Implementado con **launcher configurable** (`python` | `docker`) leyendo `drm_sidecar` del store. El MVP reporta progreso grueso (0 → 100); el parser `PROGRESS:` ya está listo para cuando el motor emita fases.

### 4.3 Autenticación

El token ya vive en la app y se usa en `getHeaders` (`udemy.ts:89`). Se lee del `store` y se pasa al sidecar **por variable de entorno** (no por argv, para no exponerlo en la lista de procesos).

### 4.4 Keys / device (config)

Carpeta de config bajo `app.getPath('userData')`:
- `keyfile.json` (KID → key).
- `devices/*.wvd`.

En Settings: importar `keyfile.json` / cargar un `.wvd`. Fase 1 puede apuntar a la carpeta del repo Python para no bloquear el spike.

### 4.5 Empaquetado (fase 2)

- Sidecar con **PyInstaller/Nuitka → un único `drm_sidecar.exe`** (sin runtime Python en la máquina del usuario).
- `ffmpeg` y `yt-dlp` como `extraResources` en `electron-builder.yml`.
- Resolver rutas de los binarios según `process.resourcesPath` en producción vs. dev.
- **Runbook de empaquetado:** ver [`PACKAGING.md`](./PACKAGING.md) (ambos repos, orden de dependencia, comandos y verificación).

## 5. Referencias verificadas (para no re-explorar)

| Qué | Dónde |
|---|---|
| `home_dir`, `devices_dir`, `key_file_path` | `udemy_downloader/Udemy.py:119-124` |
| Carga de device `.wvd` | `Udemy.py:175-182` |
| `handle_segments` (tracks cifrados + key + mux) | `Udemy.py:1567` |
| `mux_process` (`-decryption_key`) | `Udemy.py:1788` |
| `load_keys` / `save_keys` | `Udemy.py:2070` / `2080` |
| `extract_pssh` | `udemy_downloader/utils.py:35` |
| CLI `main()` / `--device` | `udemy_downloader/main.py:40` / `:208` |
| `processDownload`, nombre de archivo, `targetDir` | `src/main/download.ts:365`, `:370`, `:373` |
| Canal de progreso | `download.ts:662` (`download-progress`) |
| Regex del scanner Library | `download.ts:809` (`\[ID_(\d+)\]\.[^.]+$`) |
| `getHeaders` (auth) | `src/main/udemy.ts:89` |
| Currículum con `course_is_drmed` / `media_sources` | `udemy.ts:208` |
| `resolveChapterDir` / `sanitizeName` | `src/main/download-paths.ts` |

## 6. Secuencia del spike (MVP)

1. **Sidecar solo:** agregar `--lecture-id` y `--filename` al Python; probar por consola sobre **un** lecture de Salesforce (ej. `53851893`) → obtener un `.mov` reproducible. *Esto valida keys/CDM/ffmpeg, lo riesgoso.*
2. **Enganche:** cablear `spawn` en `download.ts` detrás de un flag, para ese mismo lecture.
3. **Progreso + cancel** en la cola.
4. **Config** de keys/device desde `userData` + UI en Settings.
5. **Empaquetado:** PyInstaller + `extraResources`.

> El paso 1 decide todo: si el Python produce el `.mov` correcto para ese ID, el resto es plomería.

## 7. Criterios de aceptación (del MVP)

- [x] Un lecture DRM de prueba produce un archivo reproducible con `[ID_<id>]` (spike: `spike [ID_53851893].mov`, 98.65 MB, h264+aac). El prefijo `<NN> - <título>` lo definirá el sidecar al invocarlo.
- [ ] El archivo aparece en la Library (matchea `\[ID_(\d+)\]\.[^.]+$`).
- [ ] La cola muestra progreso (fases: segments → license → muxing).
- [ ] Cancelar desde la UI detiene el subproceso.
- [ ] Un fallo (sin key / sin device) cae en el panel de fallidos con retry.
- [ ] No se descargan ni afectan los lectures no-DRM (siguen por el path actual).
- [x] El token no aparece en la línea de comandos del proceso. (Validado: env `UDEMY_TOKEN`; `docker run -e UDEMY_TOKEN` sin valor.)

## 8. Riesgos y caveats

- **Sin key o `.wvd` válido no hay desencriptado.** La vía `keyfile.json` es más estable que el license request con `--device`.
- El endpoint de licencias de Udemy puede cambiar (vía `--device` es la más frágil).
- `ffmpeg` **no** está en el PATH hoy (verificado) → instalar/empaquetar.
- `yt-dlp` sí está instalado y Python 3.11.9 presente (entorno de desarrollo actual).
- Mismo terreno legal/ToS de siempre (descargar cursos va contra los ToS de Udemy).
- Fase 2 (empaquetado multiplataforma) es el verdadero costo: bundle, rutas, firma, notarización macOS, antivirus Windows.

## 9. Decisiones pendientes / preguntas abiertas

- ¿Un único `drm_sidecar.py` nuevo, o extender `main.py` con los flags y llamar `python -m udemy_downloader`? (recomendado: extender `main.py`).
- ¿El sidecar recibe `--course-url` o `--course-id` + portal? Definir con qué datos ya cuenta Electron.
- Formato exacto de `PROGRESS:` (JSON por línea) y fases a mapear a la UI.
- ¿Contenedor de salida `.mov` (como hoy) o `.mp4`? Mantener `.mov` para no romper el scanner.
- Ubicación de la config de keys/device en `userData`.

## 10. Progreso

> Actualizado: 2026-12-05

- [x] Spike paso 1 — sidecar produce `.mov` reproducible para `53851893`
  - [x] `--lecture-id` y `--filename` agregados a `main.py` / `Udemy.py` (opt-in; flujo de curso completo intacto).
  - [x] Parseo de flags verificado (`--help` exit 0) y `py_compile` OK.
  - [x] Corrida real end-to-end OK (Docker + token + `keyfile.json`, sin `.wvd`): `spike [ID_53851893].mov` = 98.65 MB, `ffprobe` h264+aac, 557.25 s.
- [x] Spike paso 2 — `spawn` desde `download.ts`
  - [x] `src/main/drm-sidecar.ts` (helpers puros: config, URL, invocación `python`/`docker`, parseo de progreso, búsqueda/movida del archivo).
  - [x] `download.ts`: rama DRM opt-in (`drm_sidecar.enabled`), `downloadDrmLecture()` con `spawn`, emisión al canal `download-progress` existente y cancel por kill del sidecar.
  - [x] `DownloadRequest.courseUrl` poblado desde `course.url` (slug) en el renderer y resuelto a URL absoluta en `index.ts`; fallback al id numérico.
  - [x] Python: token por env `UDEMY_TOKEN` (nunca argv) en `main.py`.
  - [x] Tests (`drm-sidecar.test.ts`, 14) + `typecheck` + `lint` + suite completa (63) OK.
  - [x] Invocación docker real validada (`-e UDEMY_TOKEN`, `-o /out`, `--lecture-id`, `--filename`): `smoke [ID_53851893].mov` = 103,440,141 bytes.
  - [x] Progreso por fase: el motor emite `PROGRESS:{"phase","percent"}` (download 5/55 → license 65 → mux 80/95 → done 100) y `download.ts` lo reenvía al canal `download-progress`. Validado con corrida docker real.
- [x] Spike paso 3 — progreso + cancel
- [x] Spike paso 4 — config keys/device en `userData`
- [x] E2E GUI: el primer video DRM (`53851893`) se descargó desde la app (103,440,141 bytes, mismo hash/tamaño que la verificación manual).
- [x] Soporte `.wvd`: campo `device` en la config, `--device` en la invocación, detección de `devices/*.wvd` y selector en Settings.
- [x] Marcado DRM pre-descarga: badge por curso/lección, botón **Scan DRM** y persistencia de resúmenes (commit `121057f`).
- [x] Spike paso 5 — empaquetado PyInstaller + extraResources

### Registro

- **2026-12-10 — Paso 5 (empaquetado bundled).** Nuevo launcher `bundled` (default): `DrmSidecarConfig.launcher` suma `'bundled'` y `sidecarDir?`; `buildDrmInvocation` ejecuta `<sidecarDir>/drm_sidecar/drm_sidecar.exe` con cwd = config dir y antepone `<sidecarDir>/bin` al `PATH` (ffmpeg/ffprobe/aria2c/yt-dlp). `download.ts` resuelve el base dir en runtime (`UDELER_SIDECAR_DIR` → `resourcesPath/sidecar` empaquetado → `resources/sidecar` en dev). `settings` suma la opción Bundled y oculta imagen/python en ese modo. `electron-builder.yml` (win) agrega `extraResources: resources/sidecar` y excluye `!resources/sidecar/**` del asar (evita duplicar ~288 MB). `scripts/prepare-sidecar.ts` (+ `npm run prepare:sidecar`, encadenado en `build:win`) ensambla `resources/sidecar/{drm_sidecar,bin}` desde `../udemy-downloader/dist/drm_sidecar` y `../udemy-downloader/sidecar-bin` (binarios git-ignored). `yt-dlp` se toma del release oficial self-contained (el `.exe` de pip es un stub de 0.1 MB). Validado: `typecheck` + `lint` + 101 tests; E2E con el layout empaquetado real (solo `sidecar/bin` en PATH) → `bundled [ID_53851893].mov` 103,442,359 bytes, h264+aac, 557.25 s; `electron-builder --win --dir` deja una sola copia en `resources/sidecar` (app.asar 12.6 MB) y el exe arranca (`--help` exit 0).

- **2026-12-07 — Marcado DRM pre-descarga.** El mapeo de `fetch-curriculum` descartaba `course_is_drmed` y `media_sources`; ahora `mapCurriculumItem` los conserva como `isDrm` (solo assets `Video`) y `summarizeCourseDrm` resume por curso. `MyCoursesTab` muestra un badge por curso (con `drmLectures/totalLectures`) y por lección, y suma **Scan DRM** para recorrer la biblioteca y persistir `drm_course_summaries` con un solo write; abrir un curso o encolarlo en batch también actualiza su resumen. Con el sidecar apagado, el botón de descarga marca DRM antes de intentar; con el sidecar encendido el badge se mantiene pero la descarga queda habilitada. Tests 95. Commit `121057f`.

- **2026-12-07 — Soporte `.wvd` (escala 300+ videos).** El modo keyfile manual no escala. `DrmSidecarConfig.device` + `normalizeDeviceName` (trim, quita `.wvd`, rechaza paths); `buildDrmInvocation` agrega `--device` en ambos launchers; `validateDrmConfig` devuelve `devices` y valida el device elegido; SettingsTab suma input con datalist poblado por el Test. El mount `/cfg` es rw, así que el motor puede guardar las keys que va obteniendo en `keyfile.json`. Tests 85. Commit `e336b72`. Falta el `.wvd` (lo aporta el usuario; el motor no lo genera) para verificar E2E.

- **2026-12-07 — Diagnóstico de los 6 fallos de la sección 1 + error accionable.** No era un bug de plomería: `keyfile.json` tiene **un solo KID** (`3efe4244960d4980819d1f4c776a45b5`, el de `53851893`) y `devices/` está vacío. El motor loguea `No key found and no device is available to make a license request, skipping!`, deja los `*.encrypted.*` y sale con exit 0. Por eso los otros 6 videos fallan: falta su KID/key (o un `.wvd` + `--device`). Se agregó `classifyDrmFailure`/`hasEncryptedRemnants` en `drm-sidecar.ts` y `download.ts` ahora captura el stdout del motor y muestra `no content key... Add its KID/key to keyfile.json or provide a .wvd device` en vez de "produced no output file". Tests 78 (4 nuevos). Commit `0b3e2c4`. También se revirtió el cambio de `buildCourseUrl` basado en la falsa pista de la URL cacheada (el slug era correcto).

- **2026-12-05 — Paso 1 (código).** Se agregaron `--lecture-id` (filtra por `lecture["id"]` en `process_parsed_content`) y `--filename` (override del nombre de salida). Ambos son opt-in: sin los flags, el flujo de curso completo no cambia. Verificado con `py_compile` y con el parseo de `--help`.
- **2026-12-05 — Fork + Docker.** Fork creado: `BenjaMolina/udemy-downloader` (`origin`), `upstream` = `Puyodead1/udemy-downloader`, branch `custom`. Imagen Docker construida OK (`docker compose build`) con deps + `ffmpeg` + `aria2`; verificado que `python -m udemy_downloader --help` dentro del contenedor muestra `--lecture-id`/`--filename`.
- **2026-12-05 — Verificación de flujo DRM.** Confirmado en código (`Udemy.py`): `lecture_id_filter` (1138–1142) saltea lectures no coincidentes; `filename_override` (1186–1190) define `lecture_path`; `handle_segments` hace `temp_output_path.rename(output_path)` (1735), así que el override llega al archivo final tras descifrar/mergear. Sin bug de naming.
- **2026-12-05 - Paso 4 (config + UI).** Se movio `DrmSidecarConfig` a `src/preload/types/ipc-types.d.ts` y se agrego `DrmSidecarCheckResult`. Tres canales IPC nuevos con manifiesto en `security/audit.ts`: `get-drm-config` (merge de defaults + store), `set-drm-config`, `drm-sidecar-check` (validacion read-only de config dir). `buildDefaultDrmConfig(userDataDir)` siembra `drm_sidecar` deshabilitado al arranque; `validateDrmConfig` reporta configDirExists/keyfileFound/deviceCount/messages. SettingsTab suma tarjeta DRM (toggle, launcher docker/python, imagen o pythonPath, selector de carpeta, boton Test) integrada en dirty/save/reset. i18n en `EnglishUS.ts`. Tests: +8 (71 verdes). Commits `8b4d348` y `43a8ada` en `feat/drm-sidecar-config`.
- **2026-12-05 - Paso 3 (progreso + bugfix docker).** `utils.emit_progress()` imprime `PROGRESS:{"phase","percent"}` (flush); `Udemy.handle_segments` emite download 5/55, license 65, mux 80/95, done 100. Corrida docker real con config dir temporal: los 6 marcadores llegaron por stdout y el archivo final fue `progress [ID_53851893].mov` = 103,440,141 bytes. **Bug encontrado:** `-w /cfg` rompia `python -m udemy_downloader` cuando el config dir no contiene el paquete (el test previo lo enmascaraba usando el repo como config dir); se agrego `-e PYTHONPATH=/app` a la invocacion docker y su assert en tests. Cancel sigue siendo kill del child (`activeSidecars`).
- **2026-12-05 — Spike paso 2 (enganche) OK.** `src/main/drm-sidecar.ts` (helpers puros, sin Electron) + rama DRM opt-in en `download.ts` (`drm_sidecar.enabled` en el store, `req.type === 'Video'`, señal `media_sources` DASH o sin `downloadUrl`). Launcher configurable `python`/`docker`; token solo por env `UDEMY_TOKEN`. `DownloadRequest.courseUrl` sale de `course.url` (slug) y se hace absoluto en `index.ts` (`buildCourseUrl` cae al id numérico si falta). Verificado: `npm run typecheck`, `lint`, suite 63 tests (14 nuevos), y corrida docker real con la forma exacta de `buildDrmInvocation` (token por env, sin `-b`) → `smoke [ID_53851893].mov` = 103,440,141 bytes. Nota: el launcher `python` local no corre (faltan `pywidevine`/`ffmpeg`); `docker` es el path validado hoy. Pendiente: progreso por fase y cancel E2E dentro de la app.
- **2026-12-05 — Corrida real (Spike paso 1) OK.** Con `.env` (Bearer + Course URL) y `keyfile.json` (1 key, sin `.wvd`), `docker compose run … --lecture-id 53851893 --filename "spike [ID_53851893].mov"` descargó, desencriptó y muxeó: `1 downloaded, 0 failed`. Salida: `output/object-oriented-programming-concepts-in-salesforce-apex/01 - …/spike [ID_53851893].mov` (98.65 MB, `ffprobe`: h264 + aac, 557.25 s). **Decisivo resuelto:** el KID del `keyfile.json` coincidió con el PSSH → no se necesitó `.wvd` ni license request. Próximo: Spike paso 2 (`spawn` desde `download.ts`).

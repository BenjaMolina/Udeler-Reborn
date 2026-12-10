# Empaquetado del sidecar DRM (Udeler-Reborn + udemy-downloader)

Runbook reproducible para producir la app con descarga DRM incluida. El objetivo es que
el usuario final **no** necesite Python, Docker, ffmpeg ni yt-dlp: todo viaja dentro del
instalador.

## Dependencia entre repos (leer primero)

Son **dos repos** y la app depende del motor:

```
[udemy-downloader]  (motor Python)                 [Udeler-Reborn]  (app Electron)
  scripts/fetch-sidecar-bin.ps1  -> sidecar-bin/     npm run prepare:sidecar
  build_sidecar.ps1             -> dist/drm_sidecar/  -> resources/sidecar/
                                   \___________________/         |
                                    (prepare-sidecar.ts los lee)  v
                                                    npm run build:win (electron-builder)
```

`Udeler-Reborn/scripts/prepare-sidecar.ts` lee por defecto:

- motor: `../udemy-downloader/dist/drm_sidecar`
- binarios: `../udemy-downloader/sidecar-bin`

Por eso, **por defecto los dos repos deben ser hermanos** (mismo directorio padre):

```
<padre>\
  udemy-downloader\
  Udeler-Reborn\
```

Si están en otra ubicación, exportá las variables de entorno antes de empaquetar:

```
set UDELER_ENGINE_DIST=C:\ruta\a\udemy-downloader\dist\drm_sidecar
set UDELER_SIDECAR_BIN=C:\ruta\a\udemy-downloader\sidecar-bin
```

Requisitos: **Windows** (el motor se compila a `.exe`), Python 3.11 para el build del motor,
Node.js + npm para la app. Mac/Linux no están configurados todavía.

## Paso 1 — Repo motor (udemy-downloader)

### 1a. Bajar los binarios externos

```
powershell -ExecutionPolicy Bypass -File scripts\fetch-sidecar-bin.ps1
```

Descarga a `sidecar-bin/` (versionado fijo + verificación SHA256):

| Binario | Origen | Tamaño aprox. |
|---|---|---|
| `ffmpeg.exe` | Gyan FFmpeg 9.0.2 essentials | 100.5 MB |
| `ffprobe.exe` | Gyan FFmpeg 9.0.2 essentials | 100.3 MB |
| `aria2c.exe` | aria2 1.37.0 (win-64) | 5.4 MB |
| `yt-dlp.exe` | yt-dlp release 2026.12.06 (self-contained) | 22.5 MB |

Notas:

- `sidecar-bin\*.exe` está git-ignored: no se versiona, se reproduce con el script.
- Si ya existen, el script sale sin hacer nada; `-Force` fuerza refresco.
- **No uses** el `yt-dlp.exe` de `pip`: es un stub de ~0.1 MB y no funciona standalone.
- Para subir una versión: actualizá la URL y el SHA256 esperado en el script.

### 1b. Compilar el motor a `.exe`

```
.\build_sidecar.ps1
```

- Genera `dist\drm_sidecar\drm_sidecar.exe` + `_internal\` (bundle **onedir**).
- Crea un venv, instala `requirements.txt` + PyInstaller y compila.
- Opciones: `-SkipInstall` (reusa el venv), `-Clean` (fuerza recompilación completa).
- Sanity check: `dist\drm_sidecar\drm_sidecar.exe --help` debe salir con código 0.

## Paso 2 — Repo app (Udeler-Reborn)

```
npm install
npm run prepare:sidecar
```

`prepare:sidecar` arma `resources\sidecar\` con esta forma exacta:

```
resources\sidecar\
  drm_sidecar\        (copia de dist\drm_sidecar: .exe + _internal)
  bin\                (ffmpeg.exe, ffprobe.exe, aria2c.exe, yt-dlp.exe)
```

`resources\sidecar` está git-ignored (~288 MB).

### Empaquetar

Para **probar sin publicar** (recomendado para verificar localmente):

```
npm run typecheck
npx electron-vite build
npx electron-builder --win --dir --publish never
```

Salida: `dist\win-unpacked\udeler-reborn.exe` (+ `dist\win-unpacked\resources\sidecar\`).

Para generar los **instaladores** (NSIS/portable/appx) sin publicar:

```
npx electron-builder --win --publish never
```

> `npm run build:win` encadena `prepare:sidecar` + typecheck + vite + `electron-builder --win
> --publish always`, es decir **publica a GitHub**. Usalo solo cuando quieras publicar. Para
> builds locales usá los comandos de arriba con `--publish never`.

### Qué mete el instalador

- `electron-builder.yml` (solo `win`) declara `extraResources: resources/sidecar -> sidecar`,
  así que en el app empaquetado queda en `resources\sidecar\`.
- `files` excluye `resources/sidecar/**`, por lo que **no** se duplica dentro del `app.asar`
  (el `app.asar` queda en ~12.6 MB; verificado).
- Tamaño extra del instalador: ~288 MB (dominado por ffmpeg + ffprobe).

## Cómo lo encuentra la app en runtime

`Udeler-Reborn/src/main/download.ts` resuelve el directorio base del sidecar así:

1. `UDELER_SIDECAR_DIR` (override manual, útil en dev).
2. Empaquetado: `process.resourcesPath\sidecar`.
3. Dev: `<app>\resources\sidecar`.

Luego `buildDrmInvocation` ejecuta `<base>\drm_sidecar\drm_sidecar.exe` con `cwd` = carpeta
de configuración (para `keyfile.json` / `devices/`) y antepone `<base>\bin` al `PATH`.

## Configuración en la app

Settings → DRM:

- Launcher **Bundled (recommended)** = motor empaquetado (sin Python/Docker).
- Elegí la carpeta de config (`keyfile.json` y/o `devices\<device>.wvd`) y, si aplica, el device.
- Botón **Test** valida la carpeta y los devices.

Los launchers `Docker` y `Python` siguen disponibles para desarrollo/pruebas.

## Verificación rápida

- `dist\win-unpacked\resources\sidecar\drm_sidecar\drm_sidecar.exe --help` → exit 0.
- Una lecture DRM de prueba produce `... [ID_<id>].mov` de ~103 MB, `h264` + `aac`.
  Verificable con `resources\sidecar\bin\ffprobe.exe` sobre el archivo.

## Problemas conocidos (ya resueltos, para no repetirlos)

- **`FileNotFoundError: demoji\codes.json`** en el `.exe`: PyInstaller no recolecta data de
  paquetes solo; el build usa `--collect-data demoji`. Si agregás otra dependencia con data
  files, sumá su `--collect-data`.
- **Duplicación del sidecar** en `app.asar.unpacked`: se evita con `!resources/sidecar/**` en
  `files` + `extraResources`.
- **`yt-dlp.exe` de pip = stub**: usar el release oficial self-contained (lo hace el script).

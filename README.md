# SOWP · Portafolio

Portafolio de SOWP (Osvaldo Cerón). Página estática + un pequeño servidor (Cloudflare Worker) para el administrador.

- `index.html`: la página
- `assets/`: videos, imágenes y música
- `_headers`: caché de un año para `assets/`
- `worker/index.js`: servidor del administrador (guarda textos, canciones, fondos y videos de proyectos)
- `wrangler.jsonc`: configuración de Cloudflare (nombre `sowp`; KV `SOWP` para archivos y Durable Object `DB` para el contenido)
- `.assetsignore`: archivos que no se publican como parte del sitio

## Publicación (Cloudflare Workers, conectado a GitHub)

Cada `git push` a `main` vuelve a publicar con `npx wrangler deploy`. El almacenamiento KV y el Durable Object se crean solos al desplegar.

## Administrador

1. Abre el sitio con `?admin` al final, por ejemplo `https://sowp.osvaldoceron31.workers.dev/?admin`, y toca **⚙ Admin**.
2. La primera vez te pide **crear la contraseña** (mínimo 8 caracteres). Después solo inicia sesión.
   - Opcional: en Cloudflare → Workers → sowp → Settings → Variables and Secrets, agrega un secreto `ADMIN_PASSWORD`; si existe, esa es la contraseña.
3. Sube canciones, fondos y videos de proyectos o edita los textos: todo se guarda y publica solo en segundos (el panel dice «Guardado y publicado ✓»). Lo ve cualquier visitante al instante.

Límites del plan gratuito: hasta 200 MB por archivo y unas 1000 escrituras al día (un video de 80 MB usa unas 11).

En Netlify o en una copia sin servidor, el administrador guarda solo en el navegador donde se edita.

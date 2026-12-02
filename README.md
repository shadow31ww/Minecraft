# Bloquelandia Online

## Subir a Render (gratis)
1. Crea un repositorio en GitHub y sube TODO el contenido de esta carpeta (sin `node_modules`).
2. En https://render.com → **New → Blueprint** (o **New → Web Service**) y elige el repositorio.
   - Con Blueprint se lee `render.yaml` solo.
   - A mano: Runtime **Node**, Build `npm install`, Start `npm start`, Health Check Path `/health`.
3. Cuando termine, abre la URL `https://TU-APP.onrender.com`.

## Cómo se juega online
- **Anfitrión:** Jugar → elige o crea un mundo → **🌐 Jugar online en este mundo** → pon contraseña (mín. 4) → aparece el **código** de 6 letras. También puedes abrirlo desde el menú de pausa con «Abrir este mundo online».
- **Invitado:** Jugar → **🔗 Unirse a un mundo online** → código + contraseña.
- Todos los jugadores deben abrir la misma URL de Render.

## Notas
- El mundo se guarda en el navegador del anfitrión. Los invitados guardan solo su inventario.
- El anfitrión simula cultivos, árboles y fluidos: si se desconecta, la sala espera 3 minutos.
- Render gratis se duerme tras ~15 min sin uso: la primera conexión tarda ~30 s.
- Mobs/animales son locales a cada jugador; hornos no compartidos. Dormir: la noche solo pasa si TODOS los jugadores se acuestan en una cama.
- Local: `npm install && npm start` → http://localhost:3000

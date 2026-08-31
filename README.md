# Pack

A mobile-first Progressive Web App for remembering the people you meet. Built for speed — save someone in under 15 seconds.

## Features

- **Quick capture** — Add people with minimal typing
- **Full-text search** — Search across all fields (name, company, location, tags, notes, phone, etc.)
- **Interaction timeline** — Track every conversation and follow-up
- **Favorites** — Star important contacts
- **Locations** — Auto-indexed places where you met people
- **Dashboard** — Stats on your network
- **Offline-first** — SQLite storage with PWA support
- **Export/Import** — CSV, JSON, and SQLite backups

## Tech Stack

- React 19 + TypeScript
- Vite 8
- Tailwind CSS 4
- React Router 7
- Framer Motion
- Mapbox GL JS (places map + search)
- SQLite (sql.js on web, Capacitor SQLite on native)
- Capacitor 8 for iOS/Android
- Supabase (optional cloud sync)

## Getting Started

```bash
npm install
cp .env.example .env.local   # set VITE_MAPBOX_ACCESS_TOKEN (and Supabase if using sync)
npm run dev
```

Open [http://localhost:5173](http://localhost:5173)

### Linux server (Debian / Ubuntu LXC)

```bash
git clone https://github.com/Jallison154/PACK.git
cd PACK
chmod +x install.sh update.sh uninstall.sh
./install.sh    # use sudo ./install.sh if not root
```

If clone asks for a password, the repo is private — use a [GitHub token or SSH key](DEPLOYMENT.md#private-github-repository), or make the repo public.

See **[DEPLOYMENT.md](./DEPLOYMENT.md)** for server install and **[SUPABASE.md](./SUPABASE.md)** for cloud accounts & sync.

## Build

```bash
npm run build
npm run preview
```

Production output is written to **`dist/`**. For self-hosted deployment (Docker/Portainer, Nginx, Proxmox LXC, Cloudflare Tunnel), see **[DEPLOYMENT.md](./DEPLOYMENT.md)**.

### Docker / Portainer

```bash
cp .env.example .env   # set VITE_MAPBOX_ACCESS_TOKEN (and Supabase if using sync)
docker compose up -d --build
```

Open [http://localhost:8080](http://localhost:8080). See **[DEPLOYMENT.md](./DEPLOYMENT.md#docker--portainer-deployment)** for the Portainer Git-stack setup.

## Native Apps

```bash
npm run build
npx cap sync
npx cap open android
npx cap open ios
```

## Design

Dark theme with Okami Designs orange accent (`#F7941D`), rounded cards, large touch targets, optimized for one-handed phone use.

## Architecture

Modular structure prepared for future features:

- Business card scanner / OCR
- AI note summarization
- Voice notes & photo attachments
- Map view
- Follow-up reminders
- Cloud sync & shared databases

## License

Private — Okami Designs

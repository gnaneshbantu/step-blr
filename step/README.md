# STEP — a community site for dancers in Bangalore

A working website. Dancers sign in with Google, post up to three short dance
clips, browse and filter other dancers, send connection requests, and message
the people who accept.

**You do not need to install any packages.** No `npm install`, no database to
set up. Everything uses what Node.js already includes.

---

## What you need first

| | |
|---|---|
| **Node.js version 22 or newer** | Required. Older versions will not work. |
| **FFmpeg** | Required. This is what shrinks clips and removes location data from them. |

To check whether you already have them, open a terminal and type:

```
node --version
ffmpeg -version
```

If `node --version` prints something starting with `v22` or higher, you are set.
If either command says "not found", install it before going further — Node.js
from nodejs.org, and FFmpeg from ffmpeg.org.

---

## Step 1 — Start it on your own computer

In a terminal, go into this folder and run:

```
cp .env.example .env
node server.js
```

Then open **http://localhost:3000** in your browser.

Because you have not set up Google sign-in yet, there is a **"Sign in without
Google"** box on the home screen. Use it to create an account and click around.
This is a local testing door — step 4 turns it off.

To stop the site, press `Ctrl + C` in the terminal.

---

## Step 2 — Make yourself the admin

Open the `.env` file in any text editor and set your own email:

```
ADMIN_EMAIL=youremail@gmail.com
```

Restart the site. When you sign in with that email, you get a link to
**http://localhost:3000/admin** — your moderation page. That is where you read
reports, hide a clip, suspend an account, and approve opportunity posts.

Opportunity posts do **not** appear publicly until you approve them there. That
is deliberate: fake casting calls are the main way dance communities online get
ruined.

---

## Step 3 — Turn on Google sign-in

This is free. You need a domain name first if you are going live; for testing on
your own computer, `http://localhost:3000` works.

1. Go to the Google Cloud console and create a new project.
2. Open **APIs & Services → OAuth consent screen**.
   - User type: **External**
   - Fill in the app name, your support email, and your privacy policy and
     terms URLs. *Google requires those two links, so write them before this step.*
   - **Set the publishing status to "In production", not "Testing".**
     Testing caps you at 100 users for the life of the project and cannot be reset.
3. Open **APIs & Services → Credentials → Create credentials → OAuth client ID**.
   - Application type: **Web application**
   - Authorised redirect URI: `http://localhost:3000/auth/google/callback`
     (and later, your live one: `https://yourdomain.com/auth/google/callback`)
4. Copy the Client ID and Client Secret into your `.env`:

```
GOOGLE_CLIENT_ID=something.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your-secret-here
```

5. Restart. The "Continue with Google" button now works.

**Only ask for the basic scopes** (name, email, profile photo). They are
classified as non-sensitive, so you skip Google's verification review, which can
take months. Asking for anything more drags you into it.

---

## Step 4 — Before you let real dancers in

Open `.env` and change these:

```
ALLOW_TEST_LOGIN=0
BASE_URL=https://yourdomain.com
HOST=0.0.0.0
```

- `ALLOW_TEST_LOGIN=0` closes the password-free testing door. **Do not skip this** —
  left on, anyone could sign in as anyone.
- `BASE_URL` must match your real address, or Google sign-in will fail.
- `HOST=0.0.0.0` lets the server accept visitors from outside your own machine.
  Only change this when the site is behind a host that provides HTTPS.

---

## Step 5 — Putting it online

You need two things:

1. **A domain name** — about ₹900 a year.
2. **A host** that runs Node.js. At 1,000 users this fits in most free tiers.

When choosing a host, check for:

- A free tier that runs Node.js 22 or newer
- **FFmpeg available**, or the ability to install it — without FFmpeg, clip
  uploads will not work
- **Persistent disk storage** — the `data/` folder must survive restarts, or you
  lose every profile and clip. Many free hosts wipe the filesystem on each deploy;
  if yours does, you need a disk add-on or a different host.
- Automatic HTTPS
- Flat pricing, **not** per-active-user

Point the host at `node server.js` as the start command. That is the whole deploy.

---

## Backups — do this weekly

Everything lives in the `data/` folder: `step.db` is the database, `clips/` holds
the videos. Copy that whole folder to your own laptop once a week.

```
cp -r data ~/step-backup-$(date +%F)
```

It takes two minutes and it is the difference between a bad week and losing the
project. Most free hosting tiers do not back anything up for you.

---

## What is in each file

| File | What it does |
|---|---|
| `server.js` | The whole server: sign-in, the API, clip processing |
| `db.js` | The database — tables and every query |
| `public/index.html` | The page the browser loads |
| `public/app.js` | The entire app the dancer sees |
| `public/styles.css` | All the styling |
| `public/admin.html` | Your moderation page |
| `.env` | Your settings. **Never share this file or put it on GitHub.** |
| `data/` | The database and the clips. Back this up. |

---

## How clips are handled

When a dancer uploads a clip, the server:

1. Rejects it if it is longer than 30 seconds
2. Rejects anything over 150 MB at upload (a 30-second 4K phone clip is
   usually 60–120 MB, so this has to be generous)
3. Re-encodes it to 720p and **strips every piece of metadata**, trying
   progressively lower quality until it fits under 5 MB
4. Stores only the small version

Step 3 matters more than it looks. **Phone videos carry GPS coordinates inside
the file.** A dancer films at home, uploads, and without this step the file
contains their address. Tested: a 60 MB clip with GPS tags became 2.4 MB with no
location data.

---

## Settings you can change in `.env`

| Setting | Default | What it does |
|---|---|---|
| `MAX_CLIP_SECONDS` | 30 | Longest clip allowed |
| `MAX_CLIP_MB` | 5 | Size clips are shrunk to |
| `MAX_UPLOAD_MB` | 150 | Biggest raw upload accepted |
| `REQUESTS_PER_DAY` | 15 | Connection requests per person per day — this is your anti-spam limit |

---

## Privacy rules built in

- No phone numbers and no addresses are ever asked for or shown
- Location is **area only** (Indiranagar, Koramangala), and dancers can hide it
- Each dancer controls what is visible: Instagram, area, experience, bio,
  collaboration interests. Name, clips and styles are always shown — that is how
  people find each other
- All location data is stripped from every clip
- Blocking is mutual, ends the connection, and deletes the conversation
- Reports do not reveal who reported
- Clips are only served to signed-in users
- A profile stays hidden from Discover until it has a clip and a dance style

---

## The thing this code cannot do for you

Discover is empty until dancers join. **Personally recruit 60–100 dancers before
you launch.** Walk into studios in Indiranagar, Koramangala and Jayanagar, help
people fill in their profiles, get a clip from each. A dancer who signs up and
sees an empty page never comes back.

That part is unglamorous and it is the whole game.

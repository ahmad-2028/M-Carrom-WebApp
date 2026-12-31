# M-Carrom

Play **Ad Free** carrom your way: challenge a friend online, take on a bot, or enjoy a quick offline match.

## What you can do

- Play **M-Freestyle** or **M-Board** matches.
- Choose a rack of **6 or 9 coins per color**, with the red queen in play.
- Start offline games without creating an account, or play against a bot.
- Create an account with email and password, or configure Google sign-in.
- Add friends, see who's online, and send online match invites.
- Reconnect to an online match after a temporary disconnect.
- Keep account, match, and player-stat data in MySQL.

## Run locally

### Requirements

- Node.js 22 or newer
- MySQL

### Setup

1. Clone the repository and enter the project folder:

   ```bash
   git clone https://github.com/ahmad-2028/M-Carrom-Web-App-.git
   cd M-Carrom-Web-App-
   ```

2. Install dependencies:

   ```bash
   npm install
   ```

3. Create a MySQL database named `carrom`, then create a `.env` file in the project root:

   ```env
   PORT=3000
   DB_HOST=localhost
   DB_PORT=3306
   DB_USER=root
   DB_PASSWORD=your-mysql-password
   DB_NAME=carrom
   JWT_SECRET=replace-this-with-a-private-random-secret-at-least-32-characters-long
   GOOGLE_CLIENT_ID=
   GOOGLE_CLIENT_SECRET=
   ```

   Set `JWT_SECRET` to a private, random value of at least 32 characters. Keep `.env` private; it is excluded from Git.

4. Start the server:

   ```bash
   npm start
   ```

5. Open [http://localhost:3000](http://localhost:3000).

The server creates the required account, friend, match, and player-stat tables on startup. If Google sign-in is needed, set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env`, then add `http://localhost:3000` as an authorized JavaScript origin for the OAuth client in Google Cloud Console. Email/password accounts and offline games work without Google sign-in.

## Online matches

Sign in, open **Set Up an Online match**, choose **Setup**, select a game mode and coin count, then invite an online friend. Both players need to be signed in and connected. Invites expire after 30 seconds; once accepted, the match begins after a short countdown. If a player disconnects, they have 30 seconds to reconnect.

## Tests

Run the test suite with:

```bash
npm test
```

## Sound credits

Game sound effects are CC0 recordings from [OpenGameArt](https://opengameart.org/): Kenney's *54 Casino Sound Effects* (coin hits and pocket tap), rubberduck's *100 CC0 Metal and Wood SFX* (rail knock), *UI Sound Effects* (foul buzz, queen-cover chime, and timeout tone), *Win sound* (match victory), and *Game Over Trumpet SFX* (match defeat).

<div align="center">

Made by **[Ahmad](https://meshid.online/ahm19)** <br>
You can pay a visit to my NFC Business **[MESHID](https://meshid.online)** <br>
My portfolio **[Ahmad Hussain](https://knowahmad.meshid.online)** <br>
If you like and use my work, **[Support ME](https://supportkori.com/ahm27)** 🌷 <br>
⭐ If this template helps you, give the repo a star!

</div>

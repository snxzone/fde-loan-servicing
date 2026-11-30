# Try the loan servicing assistant

## Try it in your browser

1. [Open the live demo](https://bm1.snxlabs.in/). It starts with Asha, a fictional borrower.
2. Type **“Why did my EMI change?”** Open the sources below the answer to see the loan records behind it.
3. To try the same conversation by voice, select **Voice**, allow microphone access, and ask **“What if I prepay ₹50,000 today?”**

## Run it on your computer

You’ll need Git and Docker with Compose. Start Docker, then run these commands in a terminal.

```sh
git clone https://github.com/snxzone/fde-loan-servicing.git
cd fde-loan-servicing
cp .env.example .env
```

For the built-in text demo, you can leave `.env` as it is. For live voice or model-assisted text, open `.env` and set `OPENAI_API_KEY` to your own project key before starting the app.

```sh
docker compose up --build -d
```

Open [the local demo](http://127.0.0.1:4318). The app loads the sample accounts into PostgreSQL on startup.

When you’re finished, run `docker compose stop` from the same folder.

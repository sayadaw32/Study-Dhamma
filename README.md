# Lesson Translator

Setup:
1. Firebase project -> Web app config, enable Anonymous auth, create Firestore, paste firestore.rules
2. Add `yourname.github.io` to Firebase Auth -> Authorized domains
3. Gemini API key from aistudio.google.com/apikey (restrict by HTTP referrer)
4. Push to GitHub, add the 8 secrets from .env.example under Settings -> Secrets and variables -> Actions
5. Settings -> Pages -> Source: GitHub Actions
6. Push to main -> deployed

Local: copy .env.example to .env, fill in, then `npm install && npm run dev`

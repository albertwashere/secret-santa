# Secret Santa

Aplicatie statica (`index.html`) plus o functie Vercel (`api/group.js`) care tine grupul in Upstash Redis.

## Deploy pe Vercel

1. Importa repo-ul in Vercel. Nu e nevoie de nicio setare de build.
2. In proiect: **Storage > Create Database > Upstash for Redis**, apoi conecteaza baza la proiect.
   Integrarea adauga singura `KV_REST_API_URL` si `KV_REST_API_TOKEN`.
3. La **Settings > Environment Variables** adauga `ADMIN_PIN`: 4 cifre, PIN-ul cu care organizatorul intra in panou.
   Nu il scrie in cod, repo-ul e public.
4. Fa **Redeploy**, ca functia sa primeasca variabilele.

Pana la pasul 2, panoul afiseaza "Baza de date nu e conectata inca in Vercel."
Grupurile se sterg singure dupa 180 de zile.

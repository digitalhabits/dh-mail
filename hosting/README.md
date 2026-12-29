# Gmail sign-in service (mail.digitalhabits.org)

Google requires a client secret from a desktop app. The released Mail app
does not contain the secret. The app sends its token request to this service.
The service adds the secret, sends the request to Google and returns Google's
answer.

- The service stores nothing. It writes no code, token or address to a log.
- No mail goes through it. The app reads and sends mail directly with Google.
- Outlook and Exchange accounts do not use it.

| Address | What it does |
| --- | --- |
| `POST /google-token` | Sign-in and token renewal, for the one Mail client only |
| `GET /health` | `200` if Google accepts the client id and the secret, `503` if not |
| `GET /` | One line of text about the service |

If the service stops, Gmail accounts stop their sync within about 50 minutes.
No mail is lost. The app tries again, and users do not connect again. New
Gmail accounts cannot connect until the service is back.

## Work on it

```bash
npm ci
npm test
GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm start
```

Then open `http://localhost:3000/health`.

## Set it up on AWS

Use the region **eu-north-1 (Stockholm)** for steps 1 to 4.

### 1. Store the secret

1. Open **Secrets Manager > Store a new secret**.
2. Select **Other type of secret**.
3. Add two keys: `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. Use the values
   of the public Mail client, not of an internal client.
4. Set the name to `digital-habits-mail/google`. Do not turn on rotation.
5. Copy the ARN of the secret.

Do not put the secret in the Amplify environment variables. Amplify can write
them into build files.

### 2. Make the role

In **IAM > Roles > Create role**, select **Custom trust policy** and paste:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Service": "amplify.amazonaws.com" },
      "Action": "sts:AssumeRole"
    }
  ]
}
```

Name the role `digital-habits-mail-signin`. Then add this inline policy, with
the ARN from step 1:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "secretsmanager:GetSecretValue",
      "Resource": "THE_ARN_OF_THE_SECRET"
    }
  ]
}
```

### 3. Make the Amplify app

1. Open **Amplify > Create new app > GitHub** and select this repository and
   the branch `main`.
2. Select **My app is a monorepo**. Set the root directory to `hosting`.
3. Replace the build settings that Amplify shows with the text of
   [amplify.yml](amplify.yml). Amplify does not read the file by itself.
4. Deploy the app.
5. In **App settings > IAM roles**, set the **Compute role** to
   `digital-habits-mail-signin`.
6. In **App settings > Branch settings**, turn off **Auto-build** for `main`.
   A new Mail version then does not deploy this service again.
7. Select **Redeploy this version**. The role applies from the next
   deployment.
8. Open `/health` at the `amplifyapp.com` address. It must show `{"ok":true}`.

### 4. Add the address

In **Hosting > Custom domains**, add `mail.digitalhabits.org` for the branch
`main`. The address is for this service only. It does not change email for
`digitalhabits.org`.

Open `https://mail.digitalhabits.org/health`. It must show `{"ok":true}`.

### 5. Add the alert

Route 53 health checks send their numbers to **us-east-1 (N. Virginia)**. Make
the alarm there.

1. Open **Route 53 > Health checks > Create health check**.
2. Set the endpoint to the domain name `mail.digitalhabits.org`, protocol
   HTTPS, port 443, path `/health`.
3. Use the 30-second interval and a failure threshold of 3.
4. Create an alarm with a new SNS topic. Add the email addresses that get the
   alert.
5. Click the link in the email that AWS sends. Without this step, no alert
   arrives.

The alert also comes if Google refuses the secret, because `/health` tests it.

## Release an app that uses it

Do not release an app that names `mail.digitalhabits.org` before step 4 is
complete. Without the service, no Gmail account can sign in.

## Change the service

1. Change the code and run `npm test`.
2. Push the change to `main` of this repository.
3. Open AWS CloudShell in eu-north-1 and run the command below, with the app
   id from the Amplify console. **Redeploy this version** is not the same: it
   deploys the old code again.
4. Open `/health`. If a test failed, the old version is still live.

```bash
aws amplify start-job --app-id APP_ID --branch-name main --job-type RELEASE
```

## Change the secret

1. Add a second secret to the client in the Google Cloud console.
2. Write the new value in Secrets Manager. The service reads it within 15
   minutes.
3. Open `/health`. Then wait one hour.
4. Delete the old secret in the Google Cloud console.

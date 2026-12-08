<?php

return [
    // HTTPS origin that reverse-proxies to FastAPI on the Droplet.
    'droplet_url' => 'https://YOUR_DROPLET_ORIGIN',

    // Must exactly match BACKEND_SHARED_SECRET in the Droplet .env.
    'shared_secret' => 'CHANGE_ME',

    // Access gate: the app is opened (and saved to the Home Screen) as
    // https://SITE/?token=<this value>. No token in the URL, no access.
    'access_token' => 'CHANGE_ME',
];

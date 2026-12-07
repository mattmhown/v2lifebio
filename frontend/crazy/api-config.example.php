<?php

return [
    // HTTPS origin that reverse-proxies to FastAPI on the Droplet.
    'droplet_url' => 'https://YOUR_DROPLET_ORIGIN',

    // Must exactly match BACKEND_SHARED_SECRET in the Droplet .env.
    'shared_secret' => 'CHANGE_ME',
];

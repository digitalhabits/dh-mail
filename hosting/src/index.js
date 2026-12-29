'use strict';

const { createCredentials } = require('./credentials');
const { createService } = require('./service');

const port = Number(process.env.PORT) || 3000;
createService({ credentials: createCredentials() }).listen(port, () => {
    console.log(`Gmail sign-in service on port ${port}`);
});

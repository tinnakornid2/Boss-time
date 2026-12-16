// Express 4 ignores a rejected promise from an async route: the browser then waits until Vercel
// kills the request. This passes it to the error handler, as Express 5 does. Required once, by
// server.js, before any route is added.
const Layer = require('express/lib/router/layer');

Layer.prototype.handle_request = function handle(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return next(); // an error handler
    try {
        const result = fn(req, res, next);
        if (result && typeof result.catch === 'function') result.catch(err => next(err || new Error('Request failed')));
    } catch (err) {
        next(err);
    }
};

// Lets Node.js run the sources of the engine as they are. They name the files that a build would make of them.
import { registerHooks } from 'node:module';

registerHooks({
  resolve(name, context, next) {
    try { return next(name, context); } catch (error) {
      if (!name.startsWith('.') || !name.endsWith('.js')) throw error;
      return next(name.replace(/\.js$/u, '.ts'), context);
    }
  },
});

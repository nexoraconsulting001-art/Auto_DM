import { loadMadeWith } from '../../views/buyer/made-with.js';
import { brandKitRepo } from './repo.js';

export const brand = {
  name: 'brand',
  repos: (db) => ({ brandKit: brandKitRepo(db) }),
};

/**
 * A business's settings with its brand kit attached: what every buyer page renders from. `madeWith` is the "Made with Bhava"
 * badge when the business carries it (badge.made_with, views/buyer/made-with.js), which storeLayout draws; `config` is the
 * server's (ctx.config), for the badge's sign-up address.
 */
export async function buyerSettings(repos, config) {
  const [settings, kit, madeWith] = await Promise.all([repos.settings.getAll(), repos.brandKit.get(), loadMadeWith(repos, config)]);
  return { ...settings, brand: kit, madeWith };
}

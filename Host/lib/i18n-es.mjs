// Spanish for what the host writes for people. Keys are the English texts in the code; see ui/i18n.mjs.

import { addMessages } from '../ui/i18n.mjs';
import { ES_HOST } from './i18n-es-host.mjs';
import { ES_TEAM } from './i18n-es-team.mjs';

addMessages('es', { ...ES_HOST, ...ES_TEAM });

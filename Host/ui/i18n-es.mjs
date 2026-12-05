// Spanish for the desktop page. Keys are the English texts in the code; see i18n.mjs.
// One table per module, so that each can be read next to its code.

import { addMessages } from './i18n.mjs';
import { ES_APP } from './i18n-es-app.mjs';
import { ES_SHEETS } from './i18n-es-sheets.mjs';

/** index.html, core.mjs, kit.mjs and widgets.mjs. */
const COMMON = {
  // index.html
  'File': 'Archivo',
  'Agents': 'Agentes',
  'Actions': 'Acciones',
  'View': 'Visualización',
  "Reconnecting to this computer's Relevo service…": 'Reconectando con el servicio de Relevo de este equipo…',
  // core.mjs
  'the host': 'el host',
  'Default': 'Predeterminado',
  '{percent}% used': '{percent}% usado',
  "No connection to this computer's Relevo service": 'Sin conexión con el servicio de Relevo de este equipo',
  'No connection to {host}: the message will be sent as soon as it is back': 'Sin conexión con {host}: el mensaje se enviará en cuanto vuelva',
  'available now': 'ya disponible',
  'at {time}': 'a las {time}',
  'tomorrow {time}': 'mañana {time}',
  'yesterday {time}': 'ayer {time}',
  'No reasoning': 'Sin razonamiento',
  'Minimal': 'Mínimo',
  'Low': 'Bajo',
  'Medium': 'Medio',
  'High': 'Alto',
  'Very high': 'Muy alto',
  'Maximum': 'Máximo',
  'Off': 'Desactivado',
  'On': 'Activado',
  'Ask permission': 'Pedir permiso',
  'The agent asks for approval before running commands or editing.': 'El agente pide aprobación antes de ejecutar comandos o editar.',
  'Auto-edit': 'Auto-editar',
  'Edits project files without asking; asks permission for commands.': 'Edita ficheros del proyecto sin preguntar; pide permiso para comandos.',
  'Full access': 'Acceso total',
  'No confirmations. Use it only in projects you trust.': 'Sin confirmaciones. Úsalo solo en proyectos de confianza.',
  'Plan only': 'Solo planificar',
  'Read-only: analyses and proposes a plan without touching anything.': 'Solo lectura: analiza y propone un plan sin tocar nada.',
  'tell me': 'avisarme',
  'the one with most quota': 'la de más cuota',
  'wait for the reset': 'esperar al reinicio',
  'automatic': 'automático',
  'Copied': 'Copiado',
  "Couldn't copy it": 'No he podido copiarlo',
  // kit.mjs
  'Save': 'Guardar',
  'Cancel': 'Cancelar',
  'Choose a folder': 'Elegir carpeta',
  'Choose': 'Elegir',
  'Parent folder': 'Carpeta superior',
  'Go': 'Ir',
  'Loading…': 'Cargando…',
  'No subfolders': 'Sin subcarpetas',
  // widgets.mjs
  'Not signed in': 'Sin sesión',
  'Connected': 'Conectada',
  'Checking…': 'Comprobando…',
  'resets {when}': 'se reinicia {when}',
};

addMessages('es', { ...COMMON, ...ES_APP, ...ES_SHEETS });

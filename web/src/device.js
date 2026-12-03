// What kind of device the app runs on, decided once when the page loads.
//
// touchOnly: the main input is a finger (phones, most tablets). These get the
// joystick navigation, a simpler interface and a LIMITED VIEW: nothing is
// drawn beyond VIEW_LIMIT metres (the haze closes in before that, see
// fx/haze.js) and the camera stays at most MAX_AGL metres above the ground.
// Phones can't draw the whole city at a good frame rate; this way they draw
// only a few square kilometres around the camera.
// '(pointer: coarse)' asks about the MAIN input only. We don't also require
// "no precise pointer at all" ('any-pointer: fine'): phones with a stylus
// (Samsung S Pen) report one, and would be treated like a computer. A laptop
// with a touch screen still counts as a computer: its main input is the touchpad.
// The address can force it: ...?phone or ...?desktop (e.g. http://host/?phone#lausanne).
const force = new URLSearchParams(location.search);
export const touchOnly = force.has('phone') || (!force.has('desktop') && matchMedia('(pointer: coarse)').matches);
export const VIEW_LIMIT = touchOnly ? 3000 : 0; // 0 = no limit
export const MAX_AGL = touchOnly ? 400 : Infinity;

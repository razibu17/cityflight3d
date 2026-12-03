// The on-screen joystick for touch screens: a disk (the knob) inside a circle.
// Push the knob with a finger in any direction to fly that way: up = forward,
// down = back, left/right = sideways. Pushed to the edge = full speed; let go
// and the knob springs back to the centre (stop).
//
// `el` is the circle (#stick in index.html), `knob` the disk inside it. The
// result goes to `target.stick` as {x, y} between -1 and 1 (x right, y down).
export function setupJoystick(el, knob, target) {
  let id = null, cx = 0, cy = 0;
  const R = () => el.clientWidth * 0.4; // how far the knob can move from the centre (px)
  const show = (x, y) => { knob.style.transform = `translate(${x}px, ${y}px)`; };
  const move = (e) => {
    let dx = e.clientX - cx, dy = e.clientY - cy;
    const r = R(), len = Math.hypot(dx, dy);
    if (len > r) { dx *= r / len; dy *= r / len; } // stay inside the circle
    show(dx, dy);
    target.stick.x = dx / r; target.stick.y = dy / r;
  };
  const end = (e) => {
    if (e.pointerId !== id) return;
    id = null;
    show(0, 0);
    target.stick.x = 0; target.stick.y = 0;
  };
  el.addEventListener('pointerdown', (e) => {
    if (id !== null) return;
    id = e.pointerId;
    el.setPointerCapture(id); // keep receiving the finger's moves even outside the circle
    const r = el.getBoundingClientRect();
    cx = r.left + r.width / 2; cy = r.top + r.height / 2;
    move(e);
    e.preventDefault();
  });
  el.addEventListener('pointermove', (e) => { if (e.pointerId === id) move(e); });
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

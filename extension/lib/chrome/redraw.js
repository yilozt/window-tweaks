// Queue a repaint of an actor's screen area before the actor is hidden or
// destroyed. Clutter's implicit damage for a hidden child can be lost when
// its parent already has an unclipped redraw queued; damage the stage
// rectangle directly so old chrome pixels cannot stay on screen.
import Mtk from 'gi://Mtk';

function pair(value) {
    if (Array.isArray(value))
        return value;
    return [value?.x ?? NaN, value?.y ?? NaN];
}

export function damageActor(actor) {
    if (!actor?.visible)
        return;
    try {
        const stage = global.stage;
        const stagePos = pair(stage.get_transformed_position());
        const pos = pair(actor.get_transformed_position());
        const size = pair(actor.get_transformed_size());
        const [stageX, stageY] = stagePos;
        const [x, y] = pos;
        const [width, height] = size;
        if (![stageX, stageY, x, y, width, height].every(Number.isFinite) ||
            width <= 0 || height <= 0)
            return;
        const left = Math.floor(x - stageX);
        const top = Math.floor(y - stageY);
        const right = Math.ceil(x - stageX + width);
        const bottom = Math.ceil(y - stageY + height);
        if (right <= left || bottom <= top)
            return;
        stage.queue_redraw_with_clip(Mtk.Rectangle.new(left, top,
            right - left, bottom - top));
    } catch (_e) {
        // The stage or actor is going away.
    }
}

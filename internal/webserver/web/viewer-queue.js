export function createViewerQueue(values, startId, random = Math.random) {
    const ids = [...new Set(values)];
    let shuffled = false, repeat = false, timeline = [...ids];
    let position = Math.max(0, ids.indexOf(startId));
    const mix = list => {
        const result = [...list];
        for (let i = result.length - 1; i > 0; i--) {
            const j = Math.floor(random() * (i + 1));
            [result[i], result[j]] = [result[j], result[i]];
        }
        return result;
    };
    return {
        get current() { return timeline[position]; },
        get count() { return ids.length; },
        get index() { return ids.length ? position % ids.length : 0; },
        get hasPrevious() { return ids.length > 1; },
        get hasNext() { return position + 1 < timeline.length || repeat && ids.length > 0; },
        get shuffled() { return shuffled; },
        get repeat() { return repeat; },
        neighbors(distance) {
            if (ids.length < 2) return [];
            const nearby = new Set();
            let ahead = position, behind = position;
            for (let step = 0; step < distance; step++) {
                if (ahead + 1 < timeline.length) ahead++;
                else if (!repeat) ahead -= ahead % ids.length;
                else ahead = shuffled ? timeline.length : 0;
                // A new shuffle cycle is only determined by actual navigation.
                if (ahead < timeline.length) nearby.add(timeline[ahead]);
                behind = behind > 0 ? behind - 1 : ids.length - 1;
                nearby.add(timeline[behind]);
            }
            nearby.delete(timeline[position]);
            return [...nearby];
        },
        setRepeat(value) { repeat = Boolean(value); },
        setShuffle(value) {
            if (shuffled === Boolean(value)) return;
            const current = timeline[position];
            shuffled = Boolean(value);
            timeline = shuffled ? [current, ...mix(ids.filter(id => id !== current))] : [...ids];
            position = shuffled ? 0 : Math.max(0, ids.indexOf(current));
        },
        previous() {
            if (ids.length > 1) position = position > 0 ? position - 1 : ids.length - 1;
            return timeline[position];
        },
        jump(index) {
            if (!Number.isInteger(index) || index < 0 || index >= ids.length) return false;
            position = position - position % ids.length + index;
            return true;
        },
        next() {
            if (position + 1 >= timeline.length && repeat && ids.length) {
                const cycle = shuffled ? mix(ids) : [...ids];
                // A fresh shuffle never immediately repeats the last item, unless it is the only item.
                if (shuffled && cycle.length > 1 && cycle[0] === timeline[position]) [cycle[0], cycle[1]] = [cycle[1], cycle[0]];
                timeline.push(...cycle);
            }
            if (position + 1 < timeline.length) position++;
            return timeline[position];
        },
    };
}

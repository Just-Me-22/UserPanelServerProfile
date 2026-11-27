/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";
import { GuildMemberStore, SelectedGuildStore, UserStore } from "@webpack/common";

const VARS = ["--np-plate", "--np-plate-2", "--np-plate-3"];
const ASSETS = "https://cdn.discordapp.com/assets/collectibles/";
const SIZE = 32;
const HUE_BINS = 24;
const INKS = 3;
const MIN_SHARE = 0.12;
const GRADIENT_ID = "np-ink-gradient";
const SVG_NS = "http://www.w3.org/2000/svg";
const FLOW_SECONDS = 8;
const GREY = 0.2;

const logger = new Logger("UserPanelServerProfile");
const inks = new Map<string, string[]>();

let current: string | null = null;
let stores: any[] = [];
let sheet: HTMLStyleElement | undefined;
let gradient: SVGSVGElement | undefined;

interface Bin { r: number; g: number; b: number; weight: number; }

function paint(colours: string[] | null) {
    sheet!.textContent = colours ? `:root{${VARS.map((name, at) => `${name}:${colours[at]}`).join(";")}}` : "";
}

function activeProfile() {
    const user = UserStore.getCurrentUser() as any;
    if (!user) return null;

    const guildId = SelectedGuildStore.getGuildId();
    const member = guildId ? GuildMemberStore.getMember(guildId, user.id) as any : null;

    const asset: string | null = (member?.collectibles?.nameplate ?? user.collectibles?.nameplate)?.asset ?? null;
    const colors: unknown[] = (member?.displayNameStyles ?? user.displayNameStyles)?.colors ?? [];
    const names = colors.filter((n): n is number => typeof n === "number").map(n => {
        const hex = n.toString(16).padStart(6, "0");
        return toHex(parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16));
    });
    return { asset, names };
}

function saturationOf(hex: string) {
    const value = parseInt(hex.slice(1), 16);
    const channels = [(value >> 16) & 255, (value >> 8) & 255, value & 255];
    const max = Math.max(...channels);
    return max === 0 ? 0 : (max - Math.min(...channels)) / max;
}

const isGrey = (colours: string[]) => colours.every(colour => saturationOf(colour) < GREY);

function toHex(r: number, g: number, b: number) {
    const lift = Math.max(1, 150 / Math.max(r, g, b, 1));
    const channel = (n: number) => Math.min(255, Math.round(n * lift)).toString(16).padStart(2, "0");
    return `#${channel(r)}${channel(g)}${channel(b)}`;
}

function lighten(hex: string, amount: number) {
    const value = parseInt(hex.slice(1), 16);
    const channel = (shift: number) => {
        const n = (value >> shift) & 255;
        return Math.round(n + (255 - n) * amount).toString(16).padStart(2, "0");
    };
    return `#${channel(16)}${channel(8)}${channel(0)}`;
}

function hueOf(red: number, green: number, blue: number, max: number, min: number) {
    const span = max - min;
    if (span === 0) return 0;
    const hue = max === red ? (green - blue) / span : max === green ? 2 + (blue - red) / span : 4 + (red - green) / span;
    return (hue * 60 + 360) % 360;
}

function pickHues(bins: Bin[]) {
    const ring = (at: number) => bins[(at + HUE_BINS) % HUE_BINS];
    const picks: string[] = [];
    let first = 0;

    while (picks.length < INKS) {
        let best = -1, bestWeight = 0;
        for (let at = 0; at < HUE_BINS; at++) {
            const around = ring(at - 1).weight + ring(at).weight + ring(at + 1).weight;
            if (around > bestWeight) {
                bestWeight = around;
                best = at;
            }
        }
        if (best < 0 || bestWeight < first * MIN_SHARE) break;
        first ||= bestWeight;

        const picked = [ring(best - 1), ring(best), ring(best + 1)];
        const mean = (key: "r" | "g" | "b") => picked.reduce((sum, bin) => sum + bin[key], 0) / bestWeight;
        picks.push(toHex(mean("r"), mean("g"), mean("b")));
        for (let near = -2; near <= 2; near++) Object.assign(ring(best + near), { r: 0, g: 0, b: 0, weight: 0 });
    }
    return picks;
}

function complete(picks: string[]) {
    const [base] = picks;
    const extra = [lighten(base, 0.5), lighten(base, 0.25)];
    return [...picks, ...extra].slice(0, INKS);
}

function dominant(data: Uint8ClampedArray) {
    const bins: Bin[] = Array.from({ length: HUE_BINS }, () => ({ r: 0, g: 0, b: 0, weight: 0 }));
    let softR = 0, softG = 0, softB = 0, soft = 0;

    for (let i = 0; i < data.length; i += 4) {
        const alpha = data[i + 3] / 255;
        if (alpha < 0.5) continue;

        const [red, green, blue] = [data[i], data[i + 1], data[i + 2]];
        const max = Math.max(red, green, blue);
        const min = Math.min(red, green, blue);
        const saturation = max === 0 ? 0 : (max - min) / max;

        const softWeight = saturation * alpha;
        softR += red * softWeight;
        softG += green * softWeight;
        softB += blue * softWeight;
        soft += softWeight;

        if (max < 40 || saturation < 0.15) continue;

        const weight = alpha * (0.5 + 0.5 * saturation);
        const bin = bins[Math.floor(hueOf(red, green, blue, max, min) / (360 / HUE_BINS)) % HUE_BINS];
        bin.r += red * weight;
        bin.g += green * weight;
        bin.b += blue * weight;
        bin.weight += weight;
    }

    const picks = pickHues(bins);
    if (picks.length) return complete(picks);
    // a dark or near-grey plate has no pixel saturated enough for the pass above. weighting
    // the rest by saturation keeps what little colour it has, where a flat mean of every
    // opaque pixel just averages the plate into grey.
    return soft > 0 ? complete([toHex(softR / soft, softG / soft, softB / soft)]) : null;
}

function read(url: string) {
    return new Promise<string[] | null>((resolve, reject) => {
        const image = new Image();
        image.crossOrigin = "anonymous";

        image.onload = () => {
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = SIZE;

            const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
            ctx.drawImage(image, 0, 0, SIZE, SIZE);
            resolve(dominant(ctx.getImageData(0, 0, SIZE, SIZE).data));
        };
        image.onerror = () => reject(new Error(`could not load ${url}`));

        image.src = url;
    });
}

async function apply() {
    const profile = activeProfile();
    const key = profile ? `${profile.asset}|${profile.names.join()}` : null;
    if (key === current) return;
    current = key;

    const named = profile?.names.length ? complete(profile.names) : null;
    const asset = profile?.asset;
    if (!asset) return paint(named);

    let plate = inks.get(asset);
    if (!plate) {
        // drop the previous plate's ink before reading the new one. animated plates have
        // no static.png, and leaving the old value up paints the panel a colour from a
        // nameplate that is no longer worn - worse than the stylesheet's fallback.
        paint(named);
        try {
            plate = await read(`${ASSETS}${asset}static.png`) ?? undefined;
            if (plate) inks.set(asset, plate);
        } catch (err) {
            logger.error("could not read the nameplate colour", err);
        }
    }

    if (current !== key) return;
    paint(plate && !(isGrey(plate) && named) ? plate : named);
}

function addGradient() {
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const stops = VARS.map((name, at) => `<stop offset="${at / (VARS.length - 1)}" style="stop-color:var(${name},#8FC6D1)"/>`).join("");
    const flow = still ? "" : `<animateTransform attributeName="gradientTransform" type="translate" from="0 0" to="2 2" dur="${FLOW_SECONDS}s" repeatCount="indefinite"/>`;

    gradient = document.createElementNS(SVG_NS, "svg");
    gradient.setAttribute("width", "0");
    gradient.setAttribute("height", "0");
    gradient.setAttribute("aria-hidden", "true");
    gradient.style.position = "absolute";
    gradient.innerHTML = `<defs><linearGradient id="${GRADIENT_ID}" x1="0" y1="0" x2="1" y2="1" spreadMethod="reflect">${stops}${flow}</linearGradient></defs>`;
    document.body.append(gradient);
}

export function startNameplateInk() {
    sheet = document.createElement("style");
    sheet.id = "vc-nameplate-ink";
    document.head.append(sheet);
    addGradient();

    stores = [SelectedGuildStore, UserStore, GuildMemberStore];
    for (const store of stores) store.addChangeListener(apply);
    apply();
}

export function stopNameplateInk() {
    for (const store of stores) store.removeChangeListener(apply);

    stores = [];
    current = null;
    sheet?.remove();
    sheet = undefined;
    gradient?.remove();
    gradient = undefined;
}

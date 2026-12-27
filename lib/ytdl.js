import axios from "axios";
import qs from "qs";

// Fallback YouTube→mp3 resolver used when the primary ANJAN API times out.
// ssvid.net's "convert" step is sometimes async (returns status:"converting"
// instead of an immediate dlink), so we poll it a few times before giving up.
async function resolveDownloadLink(vid, key) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const convertRes = await axios.post(
      "https://ssvid.net/api/ajax/convert?hl=en",
      qs.stringify({ vid, k: key }),
      {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        timeout: 20000,
      }
    );
    const data = convertRes.data;
    if (data?.dlink) return data.dlink;
    if (data?.status === "converting") {
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    break;
  }
  return null;
}

export async function ytStreamer(query) {
  // Step 1: search ssvid.net for the video
  const searchRes = await axios.post(
    "https://ssvid.net/api/ajax/search?hl=en",
    qs.stringify({ query }),
    {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      timeout: 20000,
    }
  );

  const data = searchRes.data;
  if (!data || !data.links) throw new Error("Not_found");

  const vid = data.vid;
  const title = data.title;
  const qualities = [];

  // collect available mp4 qualities
  if (data.links.mp4) {
    for (const q of Object.keys(data.links.mp4)) {
      qualities.push({
        quality: q,
        key: data.links.mp4[q].k,
        size: data.links.mp4[q].size || null,
      });
    }
  }

  // pick best video quality (prefer 137 > 136 > 128 > 18, else first available)
  const preferredOrder = ["137", "136", "128"];
  let videoKey = null;
  for (const q of preferredOrder) {
    if (data.links.mp4 && data.links.mp4[q] && data.links.mp4[q].k) {
      videoKey = data.links.mp4[q].k;
      break;
    }
  }
  if (!videoKey) {
    for (const q of Object.keys(data.links.mp4 || {})) {
      if (data.links.mp4[q] && data.links.mp4[q].k) {
        videoKey = data.links.mp4[q].k;
        break;
      }
    }
  }

  // pick audio (mp3) key, prefer 128kbps
  let audioKey = null;
  if (data.links.mp3) {
    const mp3Keys = Object.keys(data.links.mp3);
    const k128 = mp3Keys.find((k) => k.includes("128"));
    if (k128) {
      audioKey = data.links.mp3[k128].k;
    } else if (mp3Keys.length) {
      audioKey = data.links.mp3[mp3Keys[0]].k;
    }
  }

  const video = videoKey ? await resolveDownloadLink(vid, videoKey) : null;
  const audio = audioKey ? await resolveDownloadLink(vid, audioKey) : null;

  return {
    title,
    qualities,
    video,
    audio,
    videoKey,
    audioKey,
    creator: "𝙰𝙽𝙹𝙰𝙽-𝙳𝙷𝙰𝚁",
  };
}

export default ytStreamer;

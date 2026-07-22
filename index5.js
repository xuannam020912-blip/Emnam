// music.js (fixed/stable version for discord.js-selfbot-v13 + @discordjs/voice)
// WARNING: This is a selfbot — using user tokens violates Discord TOS.

const { Client, Intents } = require("discord.js-selfbot-v13");
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  StreamType,
  NoSubscriberBehavior,
  entersState,
  VoiceConnectionStatus,
} = require("@discordjs/voice");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

// Danh sách ID những người có quyền sử dụng bot
const OWNER_IDS = ["1383118546879381626"];

// === Tải tokens từ file ===
function loadTokensFromFile(filePath) {
  if (!fs.existsSync(filePath)) {
    console.error(`File ${filePath} không tồn tại!`);
    process.exit(1);
  }
  const content = fs.readFileSync(filePath, "utf-8");
  return content.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
}
const TOKENS = loadTokensFromFile("tokens.txt");

// === Bộ nhớ tạm ===
const volumes = new Map();
const boosts = new Map();
const bassLevels = new Map();
const noEffects = new Map();
const connections = new Map();
const players = new Map();
const currentTracks = new Map();
const clients = new Map();

// === Tạo resource FFmpeg an toàn hơn ===
function createFFmpegResource(filePath, volume = 1.0, boost = 1.0, bass = 0, noEffect = false) {
  // volume * boost => final multiplier
  // clamp values to safe ranges to avoid ffmpeg crashes / insane values
  const volMul = Math.max(0.0001, Math.min(volume * boost, 1e7));
  let filterParts = [];

  if (noEffect) {
    filterParts.push("anull");
  } else {
    filterParts.push(`volume=${volMul}`);
    if (bass !== 0) {
      // bass filter: bass=g=<gain>
      // clamp bass to reasonable dB range to avoid crashes
      const clampedBass = Math.max(-500, Math.min(bass, 500));
      filterParts.push(`bass=g=${clampedBass}`);
    }
  }

  // join with comma
  const filter = filterParts.join(",");

  const args = [
    "-hide_banner",
    "-loglevel", "error",
    "-i", filePath,
    "-filter:a", filter,
    "-f", "s16le",
    "-ar", "48000",
    "-ac", "2",
    "pipe:1"
  ];

  const ffmpeg = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });

  ffmpeg.on("error", (err) => {
    console.error(`FFmpeg spawn error: ${err.message}`);
  });

  ffmpeg.stderr.on("data", (d) => {
    // log ffmpeg warnings/errors minimally
    const txt = d.toString().trim();
    if (txt) console.warn(`[ffmpeg] ${txt}`);
  });

  // If ffmpeg exits early, createAudioResource will eventually error — handled in player error handler
  return createAudioResource(ffmpeg.stdout, { inputType: StreamType.Raw });
}

// === Giúp kiểm tra channel có phải voice không (tương thích v13) ===
function isVoiceChannel(channel) {
  if (!channel) return false;
  // Discord.js-v13 channel.type may be 'GUILD_VOICE' or 'voice' depending on lib shape
  const t = channel.type;
  return t === "GUILD_VOICE" || t === "voice" || typeof channel.join === "function";
}

// === Hàm phát nhạc chính ===
async function playMusic(token, filePath, channelId, msg, client) {
  try {
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel || !isVoiceChannel(channel)) {
      // gửi thông báo an toàn: nếu msg còn hợp lệ
      try { await msg.channel.send(`Token [${token.slice(0,6)}]: Không tìm thấy kênh thoại (ID: ${channelId}).`); } catch {}
      return;
    }

    // Tạo hoặc tái sử dụng connection
    let connection = connections.get(token);
    if (!connection || connection.state?.status === "destroyed") {
      connection = joinVoiceChannel({
        channelId: channel.id,
        guildId: channel.guild ? channel.guild.id : undefined,
        adapterCreator: channel.guild ? channel.guild.voiceAdapterCreator : undefined,
        group: client.user.id, 
        selfDeaf: false,
        selfMute: false,
      });

      // chờ connection ready (30s)
      try {
        await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
        connections.set(token, connection);
      } catch (err) {
        // nếu join thất bại, destroy và thông báo
        try { connection.destroy(); } catch {}
        connections.delete(token);
        await msg.channel.send(`❌ Token [${token.slice(0,6)}]: Không thể kết nối voice: ${err.message}`);
        return;
      }
    }

    // Tạo audio player nếu chưa có
    let player = players.get(token);
    if (!player) {
      player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
      connection.subscribe(player);
      players.set(token, player);

      // khi bài hát kết thúc -> loop lại nếu hiện có track
      player.on(AudioPlayerStatus.Idle, async () => {
        const track = currentTracks.get(token);
        if (track && fs.existsSync(track.filePath)) {
          try {
            const vol = volumes.get(token) ?? 1.0;
            const boost = boosts.get(token) ?? 1.0;
            const bass = bassLevels.get(token) ?? 0;
            const noEffect = noEffects.get(token) ?? false;
            const resource = createFFmpegResource(track.filePath, vol, boost, bass, noEffect);
            player.play(resource);
          } catch (e) {
            console.error(`Player loop error [${token.slice(0,6)}]: ${e.message}`);
          }
        } else {
          // remove current track if missing
          currentTracks.delete(token);
        }
      });

      player.on("error", async (err) => {
        console.error(`Player error [${token.slice(0,6)}]:`, err);
        try { await msg.channel.send(`❌ Token [${token.slice(0,6)}] Lỗi phát nhạc: ${err.message}`); } catch {}
        // Cleanup on player error
        players.delete(token);
        const conn = connections.get(token);
        if (conn && conn.state?.status !== "destroyed") {
          try { conn.destroy(); } catch {}
        }
        connections.delete(token);
        currentTracks.delete(token);
      });
    }

    // Kiểm tra file tồn tại
    if (!fs.existsSync(filePath)) {
      await msg.channel.send(`❌ Token [${token.slice(0,6)}] Không tìm thấy file: ${filePath}`);
      return;
    }

    // Build resource & play
    const volume = volumes.get(token) ?? 1.0;
    const boost = boosts.get(token) ?? 1.0;
    const bass = bassLevels.get(token) ?? 0;
    const noEffect = noEffects.get(token) ?? false;
    const resource = createFFmpegResource(filePath, volume, boost, bass, noEffect);

    currentTracks.set(token, { filePath, channelId });
    player.play(resource);

    try {
      await msg.channel.send(
        `🎶 Token [${token.slice(0,6)}] phát **${path.basename(filePath)}** trên kênh **${channel.name}** | Volume ${Math.round(volume*100)}% | Boost ${Math.round(boost*100)}% | Bass ${bass}dB | ${noEffect ? "Effect OFF" : "Effect ON"}`
      );
    } catch (e) { /* ignore send errors */ }

  } catch (e) {
    console.error(`playMusic exception [${token.slice(0,6)}]:`, e);
    try { await msg.channel.send(`❌ Token [${token.slice(0,6)}] Lỗi: ${e.message}`); } catch {}
  }
}

// === reload track (gọi lại playMusic để áp dụng effect mới) ===
async function reloadTrack(token, msg) {
  if (currentTracks.has(token)) {
    const { filePath, channelId } = currentTracks.get(token);
    const cli = clients.get(token);
    if (cli) {
      // playMusic đã tự đảm bảo connection/player
      await playMusic(token, filePath, channelId, msg, cli);
    }
  }
}

// === Tạo client cho từng token ===
async function createClient(token) {
  const client = new Client({
    checkUpdate: false,
    intents: [Intents.FLAGS.GUILDS, Intents.FLAGS.GUILD_VOICE_STATES, Intents.FLAGS.GUILD_MESSAGES],
  });

  client.on("ready", () => {
    console.log(`[${token.slice(0,6)}] Logged in as ${client.user.username} (${client.user.id})`);
    volumes.set(token, 1.0);
    boosts.set(token, 1.0);
    bassLevels.set(token, 0);
    noEffects.set(token, false);
    clients.set(token, client);
  });

  client.on("messageCreate", async (msg) => {
    try {
      if (!msg.author || !OWNER_IDS.includes(msg.author.id)) return; // chỉ phản hồi nếu người gửi nằm trong danh sách OWNER_IDS
      if (!msg.content) return;

      const content = msg.content.trim();
      const args = content.split(/\s+/);
      const cmd = args.shift()?.toLowerCase();

      if (cmd === "!xa") {
        const channelId = args.pop();
        const fileName = args.join(" ");
        if (!fileName || !channelId) {
          msg.channel.send("Sai cú pháp! !xa <tenfile.mp3> <id_kênh_thoại>");
          return;
        }
        const filePath = path.resolve(fileName);
        if (!fs.existsSync(filePath)) {
          msg.channel.send(`Không tìm thấy file ${fileName}`);
          return;
        }
        for (const t of TOKENS) {
          currentTracks.set(t, { filePath, channelId });
          const cli = clients.get(t);
          if (cli) {
            playMusic(t, filePath, channelId, msg, cli);
            await new Promise(r => setTimeout(r, 800)); // Thêm delay 800ms để tránh rate limit khi nhiều bot join voice
          }
        }
      }

      if (cmd === "!volume") {
        const vol = parseInt(args[0]);
        if (isNaN(vol) || vol < 1 || vol > 10000000) {
          msg.channel.send("Volume phải từ 1 đến 10000000");
          return;
        }
        for (const t of TOKENS) {
          volumes.set(t, vol / 100);
          try { await msg.channel.send(`🔊 Token [${t.slice(0,6)}] đã chỉnh volume thành ${vol}%`); } catch {}
          await reloadTrack(t, msg);
        }
      }

      if (cmd === "!boost") {
        const boostVal = parseInt(args[0]);
        if (isNaN(boostVal) || boostVal < 1 || boostVal > 10000000) {
          msg.channel.send("Boost phải từ 1 đến 10000000%");
          return;
        }
        for (const t of TOKENS) {
          boosts.set(t, boostVal / 100);
          try { await msg.channel.send(`🚀 Token [${t.slice(0,6)}] Boost nhạc thành ${boostVal}%`); } catch {}
          await reloadTrack(t, msg);
        }
      }

      if (cmd === "!bass") {
        const bassVal = parseInt(args[0]);
        if (isNaN(bassVal) || bassVal < -500 || bassVal > 500) {
          msg.channel.send("Bass phải từ -500 đến 500 dB");
          return;
        }
        for (const t of TOKENS) {
          bassLevels.set(t, bassVal);
          try { await msg.channel.send(`🎚️ Token [${t.slice(0,6)}] chỉnh bass thành ${bassVal} dB`); } catch {}
          await reloadTrack(t, msg);
        }
      }

      if (cmd === "!xoatapam") {
        for (const t of TOKENS) {
          noEffects.set(t, true);
          try { await msg.channel.send(`🧹 Token [${t.slice(0,6)}] đã xóa tất cả effect tạp âm`); } catch {}
          await reloadTrack(t, msg);
        }
      }

      if (cmd === "!exit") {
        for (const t of TOKENS) {
          const player = players.get(t);
          const connection = connections.get(t);
          try { if (player) player.stop(); } catch {}
          try { if (connection && connection.state?.status !== "destroyed") connection.destroy(); } catch {}
          players.delete(t);
          connections.delete(t);
          currentTracks.delete(t);
        }
        try { await msg.channel.send("Đã thoát và dọn dẹp tất cả client."); } catch {}
      }

    } catch (err) {
      console.error("messageCreate handler error:", err);
    }
  });

  // Login client, bắt lỗi login rõ ràng
  try {
    await client.login(token);
  } catch (err) {
    console.error(`Login failed for token [${token.slice(0,6)}]: ${err.message}`);
  }
}

// === Khởi chạy tất cả client (một cách "dịch" nhưng không chặn) ===
(async () => {
  for (const token of TOKENS) {
    // tạo từng client với chút delay nhỏ để tránh quá tải
    createClient(token).catch(err => console.error("createClient error:", err));
    await new Promise(r => setTimeout(r, 200)); // 200ms gap
  }
  console.log(`✅ Đã khởi chạy (attempted) ${TOKENS.length} client`);
})();

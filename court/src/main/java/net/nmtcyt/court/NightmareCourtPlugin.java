package net.nmtcyt.court;

import org.bukkit.Bukkit;
import org.bukkit.ChatColor;
import org.bukkit.command.Command;
import org.bukkit.command.CommandExecutor;
import org.bukkit.command.CommandSender;
import org.bukkit.configuration.file.YamlConfiguration;
import org.bukkit.entity.Player;
import org.bukkit.plugin.java.JavaPlugin;

import java.io.File;
import java.io.IOException;
import java.time.Instant;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;

public final class NightmareCourtPlugin extends JavaPlugin implements CommandExecutor {
    private File recordsFile;
    private YamlConfiguration records;
    private boolean open;
    private String caseTitle = "";
    private String caseId = "";
    private final Set<UUID> attendees = new HashSet<>();
    private final Set<UUID> invitedSpeakers = new HashSet<>();

    @Override
    public void onEnable() {
        saveDefaultConfig();
        recordsFile = new File(getDataFolder(), "records.yml");
        if (!recordsFile.exists()) {
            try {
                getDataFolder().mkdirs();
                recordsFile.createNewFile();
            } catch (IOException ex) {
                getLogger().severe("Không thể tạo records.yml: " + ex.getMessage());
            }
        }
        records = YamlConfiguration.loadConfiguration(recordsFile);
        String interruptedId = records.getString("activeCaseId", "");
        if (!interruptedId.isBlank() && "OPEN".equalsIgnoreCase(records.getString("cases." + interruptedId + ".state", ""))) {
            records.set("cases." + interruptedId + ".state", "INTERRUPTED_BY_RESTART");
            records.set("cases." + interruptedId + ".closedAt", Instant.now().toString());
            records.set("activeCaseId", null);
            try { records.save(recordsFile); }
            catch (IOException ex) { getLogger().severe("Không thể đánh dấu phiên tòa bị gián đoạn: " + ex.getMessage()); }
        }
        getCommand("court").setExecutor(this);
        getLogger().info("NightmareCourt 0.2.0 đã bật.");
    }

    @Override
    public void onDisable() {
        if (open) {
            saveField("state", "INTERRUPTED_BY_RESTART");
            saveField("closedAt", Instant.now().toString());
            records.set("activeCaseId", null);
            saveRecords();
            open = false;
        }
    }

    private boolean isOwner(CommandSender sender) {
        if (!(sender instanceof Player player)) return sender.isOp();
        String configured = getConfig().getString("owner-uuid", "").trim();
        if (!configured.isEmpty()) {
            try {
                if (player.getUniqueId().equals(UUID.fromString(configured))) return true;
            } catch (IllegalArgumentException ex) {
                getLogger().warning("owner-uuid trong config.yml không hợp lệ.");
            }
        }
        return player.hasPermission("nightmarecourt.owner");
    }

    private String color(String text) {
        return ChatColor.translateAlternateColorCodes('&', text);
    }

    private void msg(CommandSender sender, String text) {
        sender.sendMessage(color(getConfig().getString("messages.prefix", "&8[&cNightmareCourt&8] &r") + text));
    }

    private void broadcast(String text) {
        Bukkit.broadcastMessage(color(getConfig().getString("messages.prefix", "&8[&cNightmareCourt&8] &r") + text));
    }

    private void saveField(String key, Object value) {
        records.set("cases." + caseId + "." + key, value);
    }

    private void saveRecords() {
        try {
            records.save(recordsFile);
        } catch (IOException ex) {
            getLogger().severe("Không thể lưu hồ sơ phiên tòa: " + ex.getMessage());
        }
    }

    private void append(String section, String value) {
        var list = records.getStringList("cases." + caseId + "." + section);
        list.add("[" + Instant.now() + "] " + value);
        records.set("cases." + caseId + "." + section, list);
        saveRecords();
    }

    private boolean requireOpen(CommandSender sender) {
        if (open) return true;
        msg(sender, "&cHiện không có phiên tòa nào đang diễn ra.");
        return false;
    }

    @Override
    public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (args.length == 0 || args[0].equalsIgnoreCase("help")) {
            msg(sender, "&f/court open <vụ việc> &7| /court join &7| /court invite <player>");
            msg(sender, "&f/court report <player> <nội dung> &7| /court speak <nội dung>");
            msg(sender, "&f/court evidence <nội dung> &7| /court note <nội dung>");
            msg(sender, "&f/court verdict <nội dung> &7| /court status &7| /court close");
            return true;
        }

        String sub = args[0].toLowerCase();
        if (sub.equals("open")) {
            if (!isOwner(sender)) { msg(sender, "&cChỉ Owner mới được mở phiên tòa."); return true; }
            if (open) { msg(sender, "&cĐang có một phiên tòa hoạt động."); return true; }
            if (args.length < 2) { msg(sender, "&cDùng: /court open <tên vụ việc>"); return true; }
            caseTitle = String.join(" ", java.util.Arrays.copyOfRange(args, 1, args.length));
            caseId = Instant.now().toEpochMilli() + "-" + UUID.randomUUID().toString().substring(0, 8);
            open = true;
            attendees.clear();
            invitedSpeakers.clear();
            if (sender instanceof Player p) attendees.add(p.getUniqueId());
            saveField("title", caseTitle);
            saveField("openedAt", Instant.now().toString());
            saveField("openedBy", sender.getName());
            saveField("state", "OPEN");
            records.set("activeCaseId", caseId);
            saveRecords();
            broadcast("&c⚖ PHIÊN TÒA ĐÃ MỞ: &f" + caseTitle);
            Bukkit.getOnlinePlayers().forEach(p -> p.sendTitle(color("&4⚖ PHIÊN TÒA"), color("&f" + caseTitle), 10, 70, 20));
            return true;
        }

        if (sub.equals("status")) {
            msg(sender, open ? "&aĐang mở: &f" + caseTitle + " &7(" + attendees.size() + " người tham dự)"
                    : "&7Hiện không có phiên tòa hoạt động.");
            return true;
        }

        if (sub.equals("join")) {
            if (!requireOpen(sender)) return true;
            if (!(sender instanceof Player p)) { msg(sender, "&cChỉ người chơi mới tham dự được."); return true; }
            attendees.add(p.getUniqueId());
            msg(sender, "&aBạn đã tham dự phiên tòa: &f" + caseTitle);
            broadcast("&7" + p.getName() + " &fđã tham dự phiên tòa.");
            return true;
        }

        if (sub.equals("invite")) {
            if (!isOwner(sender)) { msg(sender, "&cChỉ Owner mới được mời người phát biểu."); return true; }
            if (!requireOpen(sender)) return true;
            if (args.length != 2) { msg(sender, "&cDùng: /court invite <player>"); return true; }
            Player target = Bukkit.getPlayerExact(args[1]);
            if (target == null) { msg(sender, "&cNgười chơi không trực tuyến."); return true; }
            attendees.add(target.getUniqueId());
            invitedSpeakers.add(target.getUniqueId());
            msg(target, "&eOwner đã mời bạn phát biểu trong phiên tòa: &f" + caseTitle);
            broadcast("&eOwner đã mời &f" + target.getName() + " &ephát biểu.");
            return true;
        }

        if (sub.equals("close")) {
            if (!isOwner(sender)) { msg(sender, "&cChỉ Owner mới được kết thúc phiên tòa."); return true; }
            if (!requireOpen(sender)) return true;
            saveField("state", "CLOSED");
            saveField("closedAt", Instant.now().toString());
            records.set("activeCaseId", null);
            saveField("closedBy", sender.getName());
            saveRecords();
            broadcast("&c⚖ PHIÊN TÒA ĐÃ KẾT THÚC: &f" + caseTitle);
            Bukkit.getOnlinePlayers().forEach(p -> p.sendTitle(color("&4PHIÊN TÒA KẾT THÚC"), color("&f" + caseTitle), 10, 50, 20));
            open = false;
            attendees.clear();
            invitedSpeakers.clear();
            return true;
        }

        if (!requireOpen(sender)) return true;
        if (!(sender instanceof Player player)) { msg(sender, "&cLệnh này chỉ dành cho người chơi."); return true; }
        if (!attendees.contains(player.getUniqueId())) {
            msg(sender, "&cBạn cần dùng /court join trước.");
            return true;
        }

        if (sub.equals("report")) {
            if (args.length < 3) { msg(sender, "&cDùng: /court report <người bị tố cáo> <nội dung>"); return true; }
            String accused = args[1];
            String detail = String.join(" ", java.util.Arrays.copyOfRange(args, 2, args.length));
            append("reports", player.getName() + " tố cáo " + accused + ": " + detail);
            broadcast("&eĐã nhận tố cáo từ &f" + player.getName() + "&e. Owner có thể xem trong hồ sơ.");
            return true;
        }

        if (sub.equals("speak")) {
            if (args.length < 2) { msg(sender, "&cDùng: /court speak <nội dung>"); return true; }
            if (!isOwner(sender) && !invitedSpeakers.contains(player.getUniqueId())) {
                msg(sender, "&cBạn chưa được Owner mời phát biểu.");
                return true;
            }
            String detail = String.join(" ", java.util.Arrays.copyOfRange(args, 1, args.length));
            append("statements", player.getName() + ": " + detail);
            broadcast("&b[Phát biểu] &f" + player.getName() + "&7: " + detail);
            return true;
        }

        if (sub.equals("evidence")) {
            if (args.length < 2) { msg(sender, "&cDùng: /court evidence <mô tả bằng chứng>"); return true; }
            append("evidence", player.getName() + ": " + String.join(" ", java.util.Arrays.copyOfRange(args, 1, args.length)));
            msg(sender, "&aĐã ghi nhận mô tả bằng chứng. Hãy gửi vật chứng trực tiếp cho Owner để xác minh.");
            return true;
        }

        if (sub.equals("note") || sub.equals("verdict")) {
            if (!isOwner(sender)) { msg(sender, "&cChỉ Owner mới được ghi mục này."); return true; }
            if (args.length < 2) { msg(sender, "&cThiếu nội dung."); return true; }
            String value = String.join(" ", java.util.Arrays.copyOfRange(args, 1, args.length));
            append(sub.equals("note") ? "ownerNotes" : "verdicts", sender.getName() + ": " + value);
            msg(sender, "&aĐã lưu " + (sub.equals("note") ? "ghi chú" : "phán quyết") + ". Plugin không tự thi hành phán quyết.");
            return true;
        }

        msg(sender, "&cLệnh không hợp lệ. Dùng /court help.");
        return true;
    }
}

package net.nmtcyt.delivery;

import com.google.gson.*;
import net.milkbowl.vault.economy.Economy;
import org.bukkit.Bukkit;
import org.bukkit.Material;
import org.bukkit.OfflinePlayer;
import org.bukkit.command.*;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.permissions.PermissionAttachment;
import org.bukkit.inventory.ItemStack;
import org.bukkit.plugin.RegisteredServiceProvider;
import org.bukkit.plugin.java.JavaPlugin;

import java.io.*;
import java.net.URI;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.CompletableFuture;

public final class NightmareDeliveryPlugin extends JavaPlugin implements CommandExecutor, TabCompleter, Listener {
    private final Gson gson = new Gson();
    private HttpClient http;
    private Economy economy;
    private File processedFile;
    private File pendingSyncFile;
    private File pendingEscrowFile;
    private final Map<String, JsonObject> pendingEscrows = new LinkedHashMap<>();
    private boolean pendingEscrowStoreHealthy = true;
    private final Set<String> processedOrders = new HashSet<>();
    private boolean processedStoreHealthy = true;
    private final Map<String, JsonObject> pendingStatusSync = new LinkedHashMap<>();
    private final Map<UUID, PermissionAttachment> shipperAttachments = new HashMap<>();
    private String backendUrl;
    private String pluginKey;

    @Override public void onEnable() {
        saveDefaultConfig();
        backendUrl = getConfig().getString("backend.url", "").replaceAll("/+$", "");
        pluginKey = getConfig().getString("backend.plugin-key", "");
        http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
        processedFile = new File(getDataFolder(), getConfig().getString("delivery.processed-file", "processed-orders.yml"));
        pendingSyncFile = new File(getDataFolder(), getConfig().getString("delivery.pending-sync-file", "pending-status-sync.json"));
        pendingEscrowFile = new File(getDataFolder(), getConfig().getString("delivery.pending-escrow-file", "pending-escrow.json"));
        loadProcessed();
        loadPendingStatusSync();
        loadPendingEscrows();
        setupEconomy();
        Objects.requireNonNull(getCommand("giaohang")).setExecutor(this);
        Objects.requireNonNull(getCommand("shipper")).setExecutor(this);
        Objects.requireNonNull(getCommand("giaohang")).setTabCompleter(this);
        Objects.requireNonNull(getCommand("shipper")).setTabCompleter(this);
        Objects.requireNonNull(getCommand("shop")).setExecutor(this);
        Objects.requireNonNull(getCommand("shop")).setTabCompleter(this);
        getServer().getPluginManager().registerEvents(this, this);
        getServer().getScheduler().runTaskTimer(this, () -> Bukkit.getOnlinePlayers().forEach(this::refreshShipperTag), 20L, 1200L);
        getServer().getScheduler().runTaskTimerAsynchronously(this, this::retryPendingStatusSync, 100L, 1200L);
        getServer().getScheduler().runTaskTimerAsynchronously(this, this::retryPendingEscrows, 200L, 1200L);
        if (backendUrl.isBlank() || pluginKey.isBlank() || pluginKey.equals("CHANGE_ME")) {
            getLogger().warning("Backend URL/plugin-key chưa được cấu hình. Delivery API sẽ không hoạt động.");
        }
        if (economy == null) getLogger().warning("Không tìm thấy Vault Economy. Giao hàng sẽ bị khóa để tránh chuyển item không thanh toán.");
        getLogger().info("NightmareDelivery enabled.");
    }

    @EventHandler
    public void onPlayerJoin(PlayerJoinEvent event) {
        refreshShipperTag(event.getPlayer());
    }

    @EventHandler
    public void onPlayerQuit(PlayerQuitEvent event) {
        PermissionAttachment attachment = shipperAttachments.remove(event.getPlayer().getUniqueId());
        if (attachment != null) {
            event.getPlayer().removeAttachment(attachment);
        }
    }

    @Override
    public void onDisable() {
        for (Map.Entry<UUID, PermissionAttachment> entry : shipperAttachments.entrySet()) {
            Player player = Bukkit.getPlayer(entry.getKey());
            if (player != null) {
                try { player.removeAttachment(entry.getValue()); }
                catch (IllegalArgumentException ignored) { }
            }
        }
        shipperAttachments.clear();
    }

    private void refreshShipperTag(Player player) {
        final String username = player.getName();
        final UUID playerId = player.getUniqueId();
        Bukkit.getScheduler().runTaskAsynchronously(this, () -> {
            try {
                JsonObject result = request("GET", "/internal/delivery/shippers/" + username, null);
                boolean approved = result.get("approved").getAsBoolean();
                Bukkit.getScheduler().runTask(this, () -> {
                    if (!player.isOnline()) return;
                    PermissionAttachment current = shipperAttachments.get(playerId);
                    if (approved && current == null) {
                        shipperAttachments.put(playerId,
                            player.addAttachment(this, "nightmare.delivery.shipper", true));
                        player.sendMessage("§c[Shipper] §aQuyền Shipper đã được đồng bộ.");
                    } else if (!approved && current != null) {
                        player.removeAttachment(current);
                        shipperAttachments.remove(playerId);
                        player.sendMessage("§c[Shipper] §eQuyền Shipper không còn hiệu lực.");
                    }
                });
            } catch (Exception ignored) {
                // Backend outages must not grant or revoke permissions.
            }
        });
    }

    private boolean setupEconomy() {
        RegisteredServiceProvider<Economy> provider = getServer().getServicesManager().getRegistration(Economy.class);
        if (provider == null) return false;
        economy = provider.getProvider();
        return economy != null;
    }

    private void loadProcessed() {
        if (!getDataFolder().exists()) getDataFolder().mkdirs();
        if (!processedFile.exists()) return;
        try (BufferedReader reader = new BufferedReader(new FileReader(processedFile))) {
            JsonArray array = JsonParser.parseReader(reader).getAsJsonArray();
            for (JsonElement e : array) processedOrders.add(e.getAsString());
        } catch (Exception e) {
            processedStoreHealthy = false;
            getLogger().severe("processed-orders file is unreadable. Shipper delivery is disabled to prevent duplicate items; restore the file before enabling delivery.");
        }
    }

    private synchronized boolean saveProcessed() {
        if (!processedStoreHealthy) return false;
        JsonArray array = new JsonArray();
        processedOrders.forEach(array::add);
        File temp = new File(processedFile.getParentFile(), processedFile.getName() + ".tmp");
        try (Writer writer = new OutputStreamWriter(new FileOutputStream(temp), StandardCharsets.UTF_8)) {
            gson.toJson(array, writer);
        } catch (IOException e) {
            getLogger().severe("Could not persist processed order IDs: " + e.getMessage());
            return false;
        }
        try {
            java.nio.file.Files.move(temp.toPath(), processedFile.toPath(),
                java.nio.file.StandardCopyOption.REPLACE_EXISTING, java.nio.file.StandardCopyOption.ATOMIC_MOVE);
            return true;
        } catch (IOException e) {
            try {
                java.nio.file.Files.move(temp.toPath(), processedFile.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING);
                return true;
            } catch (IOException moveError) {
                getLogger().severe("Could not atomically persist processed order IDs: " + moveError.getMessage());
                return false;
            }
        }
    }

    private synchronized void loadPendingEscrows() {
        if (pendingEscrowFile == null || !pendingEscrowFile.exists()) return;
        try (Reader reader = new InputStreamReader(new FileInputStream(pendingEscrowFile), StandardCharsets.UTF_8)) {
            JsonObject root = JsonParser.parseReader(reader).getAsJsonObject();
            for (Map.Entry<String, JsonElement> entry : root.entrySet()) {
                if (entry.getValue().isJsonObject()) pendingEscrows.put(entry.getKey(), entry.getValue().getAsJsonObject());
            }
        } catch (Exception e) {
            pendingEscrowStoreHealthy = false;
            getLogger().severe("pending-escrow.json is unreadable. New item escrow is disabled; restore this file before accepting more orders.");
        }
    }

    private synchronized boolean savePendingEscrows() {
        if (!pendingEscrowStoreHealthy || pendingEscrowFile == null) return false;
        if (!getDataFolder().exists()) getDataFolder().mkdirs();
        File temp = new File(pendingEscrowFile.getParentFile(), pendingEscrowFile.getName() + ".tmp");
        try (Writer writer = new OutputStreamWriter(new FileOutputStream(temp), StandardCharsets.UTF_8)) {
            JsonObject root = new JsonObject();
            pendingEscrows.forEach(root::add);
            gson.toJson(root, writer);
        } catch (IOException e) {
            getLogger().severe("Could not save pending escrow journal: " + e.getMessage());
            return false;
        }
        try {
            java.nio.file.Files.move(temp.toPath(), pendingEscrowFile.toPath(),
                java.nio.file.StandardCopyOption.REPLACE_EXISTING, java.nio.file.StandardCopyOption.ATOMIC_MOVE);
            return true;
        } catch (IOException e) {
            try {
                java.nio.file.Files.move(temp.toPath(), pendingEscrowFile.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING);
                return true;
            } catch (IOException moveError) {
                getLogger().severe("Could not replace pending escrow journal: " + moveError.getMessage());
                return false;
            }
        }
    }

    private synchronized boolean queuePendingEscrow(String reference, String path, JsonObject body, Player player, String kind) {
        if (!pendingEscrowStoreHealthy) return false;
        JsonObject entry = new JsonObject();
        entry.addProperty("path", path);
        entry.add("body", body.deepCopy());
        entry.addProperty("playerUuid", player.getUniqueId().toString());
        entry.addProperty("playerName", player.getName());
        entry.addProperty("kind", kind);
        entry.addProperty("createdAt", System.currentTimeMillis());
        pendingEscrows.put(reference, entry);
        if (savePendingEscrows()) return true;
        pendingEscrows.remove(reference);
        return false;
    }

    private synchronized void removePendingEscrow(String reference) {
        if (pendingEscrows.remove(reference) != null) savePendingEscrows();
    }

    private void retryPendingEscrows() {
        Map<String, JsonObject> snapshot = new LinkedHashMap<>();
        synchronized (this) {
            if (!pendingEscrowStoreHealthy || pendingEscrows.isEmpty()) return;
            pendingEscrows.forEach((id, entry) -> snapshot.put(id, entry.deepCopy()));
        }
        for (Map.Entry<String, JsonObject> entry : snapshot.entrySet()) {
            try {
                JsonObject record = entry.getValue();
                request("POST", record.get("path").getAsString(), record.getAsJsonObject("body"));
                removePendingEscrow(entry.getKey());
                getLogger().info("Escrow request reconciled: " + entry.getKey());
                String playerName = record.has("playerName") ? record.get("playerName").getAsString() : "";
                Bukkit.getScheduler().runTask(this, () -> {
                    Player player = Bukkit.getPlayerExact(playerName);
                    if (player != null) player.sendMessage("§aYêu cầu ký gửi đã được backend xác nhận: " + entry.getKey());
                });
            } catch (Exception e) {
                getLogger().warning("Escrow request remains pending for " + entry.getKey() + ": " + e.getMessage());
            }
        }
    }

    private synchronized void loadPendingStatusSync() {
        if (pendingSyncFile == null || !pendingSyncFile.exists()) return;
        try (Reader reader = new InputStreamReader(new FileInputStream(pendingSyncFile), StandardCharsets.UTF_8)) {
            JsonObject root = JsonParser.parseReader(reader).getAsJsonObject();
            for (Map.Entry<String, JsonElement> entry : root.entrySet()) {
                if (entry.getValue().isJsonObject()) pendingStatusSync.put(entry.getKey(), entry.getValue().getAsJsonObject());
            }
        } catch (Exception e) {
            getLogger().severe("Pending delivery status file is unreadable. Keep a backup and reconcile orders manually: " + e.getMessage());
        }
    }

    private synchronized void savePendingStatusSync() {
        if (pendingSyncFile == null) return;
        if (!getDataFolder().exists()) getDataFolder().mkdirs();
        File temp = new File(pendingSyncFile.getParentFile(), pendingSyncFile.getName() + ".tmp");
        try (Writer writer = new OutputStreamWriter(new FileOutputStream(temp), StandardCharsets.UTF_8)) {
            JsonObject root = new JsonObject();
            pendingStatusSync.forEach(root::add);
            gson.toJson(root, writer);
        } catch (IOException e) {
            getLogger().severe("Could not save pending delivery status sync: " + e.getMessage());
            return;
        }
        try {
            java.nio.file.Files.move(temp.toPath(), pendingSyncFile.toPath(),
                java.nio.file.StandardCopyOption.REPLACE_EXISTING, java.nio.file.StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            try { java.nio.file.Files.move(temp.toPath(), pendingSyncFile.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING); }
            catch (IOException moveError) { getLogger().severe("Could not replace pending sync file: " + moveError.getMessage()); }
        }
    }

    private synchronized void queueStatusSync(String orderId, JsonObject body) {
        pendingStatusSync.put(orderId, body.deepCopy());
        savePendingStatusSync();
    }

    private void retryPendingStatusSync() {
        Map<String, JsonObject> snapshot;
        synchronized (this) {
            if (pendingStatusSync.isEmpty()) return;
            snapshot = new LinkedHashMap<>();
            pendingStatusSync.forEach((id, body) -> snapshot.put(id, body.deepCopy()));
        }
        for (Map.Entry<String, JsonObject> entry : snapshot.entrySet()) {
            try {
                request("POST", "/internal/delivery/orders/" + entry.getKey() + "/status", entry.getValue());
                synchronized (this) {
                    pendingStatusSync.remove(entry.getKey());
                    savePendingStatusSync();
                }
                getLogger().info("Delivery status synchronized for order " + entry.getKey());
            } catch (Exception e) {
                getLogger().warning("Delivery status sync pending for order " + entry.getKey() + ": " + e.getMessage());
            }
        }
    }

    private JsonObject request(String method, String path, JsonObject body) {
        try {
            if (backendUrl.isBlank() || pluginKey.isBlank() || pluginKey.equals("CHANGE_ME")) throw new IllegalStateException("Backend chưa cấu hình.");
            HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(backendUrl + path))
                    .timeout(Duration.ofSeconds(getConfig().getInt("backend.timeout-seconds", 10)))
                    .header("X-Plugin-Key", pluginKey).header("Content-Type", "application/json");
            if ("GET".equals(method)) builder.GET();
            else builder.method(method, HttpRequest.BodyPublishers.ofString(body == null ? "{}" : gson.toJson(body)));
            HttpResponse<String> response = http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
            JsonObject json = JsonParser.parseString(response.body()).getAsJsonObject();
            if (response.statusCode() < 200 || response.statusCode() >= 300) {
                throw new IllegalStateException(json.has("message") ? json.get("message").getAsString() : "Backend HTTP " + response.statusCode());
            }
            return json;
        } catch (RuntimeException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalStateException("Không kết nối được backend: " + e.getMessage(), e);
        }
    }

    private void async(Player player, Runnable work) {
        Bukkit.getScheduler().runTaskAsynchronously(this, () -> {
            try { work.run(); }
            catch (Exception e) {
                String msg = e.getMessage() == null ? "Lỗi kết nối backend." : e.getMessage();
                Bukkit.getScheduler().runTask(this, () -> player.sendMessage("§c[Delivery] " + msg));
            }
        });
    }

    @Override public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (command.getName().equalsIgnoreCase("giaohang")) return handleDelivery(sender, args);
        if (command.getName().equalsIgnoreCase("shipper")) return handleShipper(sender, args);
        if (command.getName().equalsIgnoreCase("shop")) return handleShop(sender, args);
        return true;
    }

    private boolean handleDelivery(CommandSender sender, String[] args) {
        if (!(sender instanceof Player player)) { sender.sendMessage("Lệnh này chỉ dùng trong game."); return true; }
        if (args.length >= 1 && args[0].equalsIgnoreCase("xacnhan")) {
            if (args.length < 2) { player.sendMessage("§eDùng: /giaohang xacnhan <ID>"); return true; }
            JsonObject body = new JsonObject(); body.addProperty("recipient", player.getName());
            async(player, () -> {
                request("POST", "/internal/delivery/orders/" + args[1] + "/confirm", body);
                Bukkit.getScheduler().runTask(this, () -> player.sendMessage("§aĐã xác nhận nhận đơn " + args[1] + "."));
            });
            return true;
        }
        if (args.length < 2) { player.sendMessage("§eDùng: /giaohang <người_nhận> <direct|automatic> [tip]"); return true; }
        String recipient = args[0];
        if (!recipient.matches("[A-Za-z0-9_]{3,16}") || recipient.equalsIgnoreCase(player.getName())) {
            player.sendMessage("§cTên người nhận không hợp lệ."); return true;
        }
        String mode = args[1].toLowerCase(Locale.ROOT);
        if (!mode.equals("direct") && !mode.equals("automatic")) { player.sendMessage("§cChế độ phải là direct hoặc automatic."); return true; }
        int tip = 0;
        try { if (args.length >= 3) tip = Integer.parseInt(args[2]); } catch (NumberFormatException ignored) { tip = -1; }
        if (tip < 0) { player.sendMessage("§cTip không hợp lệ."); return true; }
        final int tipAmount = tip;
        ItemStack held = player.getInventory().getItemInMainHand();
        if (held.getType() == Material.AIR) { player.sendMessage("§cHãy cầm vật phẩm muốn gửi trên tay chính."); return true; }
        ItemStack escrow = held.clone();
        String encoded = Base64.getEncoder().encodeToString(escrow.serializeAsBytes());
        String reference = UUID.randomUUID().toString();
        JsonObject item = new JsonObject();
        item.addProperty("base64", encoded);
        item.addProperty("material", escrow.getType().name());
        item.addProperty("amount", escrow.getAmount());
        JsonArray items = new JsonArray(); items.add(item);
        JsonObject body = new JsonObject();
        body.addProperty("sender", player.getName()); body.addProperty("recipient", recipient);
        body.addProperty("mode", mode); body.addProperty("tip", tipAmount);
        body.addProperty("itemSummary", escrow.getAmount() + "x " + escrow.getType().name());
        body.addProperty("pluginReference", reference); body.add("items", items);
        if (!queuePendingEscrow(reference, "/internal/delivery/orders", body, player, "delivery")) {
            player.sendMessage("§cKhông thể lưu nhật ký ký gửi an toàn. Vật phẩm vẫn ở trong túi đồ.");
            return true;
        }
        player.getInventory().setItemInMainHand(new ItemStack(Material.AIR));
        player.sendMessage("§eĐang ký gửi vật phẩm và tạo đơn...");
        async(player, () -> {
            JsonObject response = request("POST", "/internal/delivery/orders", body);
            String id = response.getAsJsonObject("order").get("id").getAsString();
            removePendingEscrow(reference);
            Bukkit.getScheduler().runTask(this, () -> player.sendMessage("§aĐã tạo đơn §e#" + id + "§a. Phí giao và tip được khóa theo cấu hình."));
        });
        return true;
    }

    private boolean handleShipper(CommandSender sender, String[] args) {
        if (!(sender instanceof Player player)) { sender.sendMessage("Lệnh này chỉ dùng trong game."); return true; }
        if (args.length == 0 || args[0].equalsIgnoreCase("help")) {
            player.sendMessage("§6§l[Shipper] §e/shipper apply <lý do> §7- nộp đơn");
            player.sendMessage("§e/shipper status §7- xem trạng thái đơn");
            player.sendMessage("§e/shipper queue | nhan <ID> | giao <ID> §7- dành cho Shipper đã duyệt");
            return true;
        }
        if (args[0].equalsIgnoreCase("apply")) {
            if (args.length < 2) { player.sendMessage("§eDùng: /shipper apply <lý do/kinh nghiệm>"); return true; }
            String reason = String.join(" ", Arrays.copyOfRange(args, 1, args.length));
            JsonObject body = new JsonObject(); body.addProperty("username", player.getName()); body.addProperty("reason", reason);
            async(player, () -> {
                JsonObject result = request("POST", "/internal/delivery/shipper/apply", body);
                Bukkit.getScheduler().runTask(this, () -> player.sendMessage("§a" + result.get("message").getAsString()));
            });
            return true;
        }
        if (args[0].equalsIgnoreCase("status")) {
            async(player, () -> {
                JsonObject result = request("GET", "/internal/delivery/shippers/" + player.getName(), null);
                boolean approved = result.get("approved").getAsBoolean();
                String status = result.has("applicationStatus") && !result.get("applicationStatus").isJsonNull() ? result.get("applicationStatus").getAsString() : "none";
                String message = approved ? "§aĐã được Owner duyệt làm Shipper." : switch (status) {
                    case "pending" -> "§eĐơn đang chờ Owner xét duyệt.";
                    case "rejected" -> "§cĐơn trước đã bị từ chối. Bạn có thể nộp lại đơn mới.";
                    case "revoked" -> "§cQuyền Shipper đã bị Owner thu hồi.";
                    default -> "§7Chưa có đơn đăng ký. Dùng /shipper apply <lý do>.";
                };
                Bukkit.getScheduler().runTask(this, () -> player.sendMessage(message));
            });
            return true;
        }
        if (!player.hasPermission("nightmare.delivery.shipper")) {
            player.sendMessage("§cBạn chưa được Owner cấp tag Shipper. Dùng /shipper apply <lý do> để nộp đơn.");
            return true;
        }
        if (args.length == 0 || args[0].equalsIgnoreCase("queue")) {
            async(player, () -> {
                JsonObject response = request("GET", "/internal/delivery/queue", null);
                JsonArray orders = response.getAsJsonArray("orders");
                Bukkit.getScheduler().runTask(this, () -> {
                    player.sendMessage("§6§l[Delivery] §fĐơn đang hoạt động: " + orders.size());
                    int shown = 0;
                    for (JsonElement e : orders) {
                        JsonObject o = e.getAsJsonObject();
                        if (!o.get("status").getAsString().equals("waiting_shipper")) continue;
                        player.sendMessage("§e#" + o.get("id").getAsString() + " §7" + o.get("sender").getAsString() + " → " + o.get("recipient").getAsString() +
                                " §f[" + o.get("mode").getAsString() + "] §a" + o.get("total").getAsInt() + " xu");
                        if (++shown >= 10) break;
                    }
                    if (shown == 0) player.sendMessage("§7Không có đơn chờ.");
                });
            });
            return true;
        }
        if (args.length < 2) { player.sendMessage("§eDùng: /shipper nhan <ID> hoặc /shipper giao <ID>"); return true; }
        String action = args[0].toLowerCase(Locale.ROOT), id = args[1];
        if (action.equals("nhan")) {
            JsonObject body = new JsonObject(); body.addProperty("shipper", player.getName());
            async(player, () -> {
                request("POST", "/internal/delivery/orders/" + id + "/claim", body);
                Bukkit.getScheduler().runTask(this, () -> player.sendMessage("§aBạn đã nhận đơn #" + id + ". Dùng /shipper giao " + id));
            });
            return true;
        }
        if (action.equals("giao")) {
            if (!processedStoreHealthy) { player.sendMessage("§cTệp chống giao trùng bị lỗi. Tạm khóa giao hàng để bảo vệ vật phẩm; Owner cần khôi phục processed-orders.yml."); return true; }
            if (processedOrders.contains(id)) { player.sendMessage("§cĐơn này đã được plugin đánh dấu xử lý. Không giao lại để tránh nhân đôi item."); return true; }
            async(player, () -> {
                JsonObject response = request("GET", "/internal/delivery/queue", null);
                JsonObject order = null;
                for (JsonElement e : response.getAsJsonArray("orders")) {
                    JsonObject candidate = e.getAsJsonObject();
                    if (candidate.get("id").getAsString().equals(id)) { order = candidate; break; }
                }
                if (order == null) throw new IllegalStateException("Không tìm thấy đơn trong hàng đợi.");
                JsonObject settings = request("GET", "/internal/delivery/config", null);
                JsonObject finalOrder = order;
                Bukkit.getScheduler().runTask(this, () -> performDelivery(player, finalOrder, settings));
            });
            return true;
        }
        player.sendMessage("§eDùng: /shipper queue | /shipper nhan <ID> | /shipper giao <ID>");
        return true;
    }

    private boolean handleShop(CommandSender sender, String[] args) {
        if (!(sender instanceof Player player)) { sender.sendMessage("Lệnh này chỉ dùng trong game."); return true; }
        if (args.length == 0 || args[0].equalsIgnoreCase("help")) {
            player.sendMessage("§6§l[Cửa hàng đặc biệt] §e/shop add <giá> <tên sản phẩm>");
            player.sendMessage("§7Owner cầm vật phẩm trên tay chính để đưa hàng vào kho.");
            return true;
        }
        if (!args[0].equalsIgnoreCase("add") || args.length < 3) {
            player.sendMessage("§eDùng: /shop add <giá> <tên sản phẩm>"); return true;
        }
        List<String> allowedOwners = getConfig().getStringList("shop.owner-usernames");
        if (allowedOwners.isEmpty()) allowedOwners = List.of("DuongZX");
        if (allowedOwners.stream().noneMatch(name -> name.equalsIgnoreCase(player.getName()))) {
            player.sendMessage("§cChỉ Owner mới được đăng sản phẩm lên cửa hàng.");
            return true;
        }
        int price;
        try { price = Integer.parseInt(args[1]); } catch (NumberFormatException ex) { price = -1; }
        if (price < 1 || price > 100000000) { player.sendMessage("§cGiá phải từ 1 đến 100.000.000 xu."); return true; }
        ItemStack held = player.getInventory().getItemInMainHand();
        if (held.getType() == Material.AIR) { player.sendMessage("§cHãy cầm vật phẩm muốn đưa lên cửa hàng."); return true; }
        ItemStack escrow = held.clone();
        String name = String.join(" ", Arrays.copyOfRange(args, 2, args.length));
        JsonObject item = new JsonObject();
        item.addProperty("base64", Base64.getEncoder().encodeToString(escrow.serializeAsBytes()));
        item.addProperty("material", escrow.getType().name());
        item.addProperty("amount", escrow.getAmount());
        String reference = UUID.randomUUID().toString();
        JsonObject body = new JsonObject();
        body.addProperty("owner", player.getName());
        body.addProperty("pluginReference", reference);
        body.addProperty("name", name);
        body.addProperty("description", "");
        body.addProperty("price", price);
        body.add("item", item);
        if (!queuePendingEscrow(reference, "/internal/store/products", body, player, "store")) {
            player.sendMessage("§cKhông thể lưu nhật ký ký gửi an toàn. Vật phẩm vẫn ở trong túi đồ.");
            return true;
        }
        player.getInventory().setItemInMainHand(new ItemStack(Material.AIR));
        player.sendMessage("§eĐang gửi sản phẩm lên cửa hàng...");
        async(player, () -> {
            JsonObject result = request("POST", "/internal/store/products", body);
            JsonObject product = result.getAsJsonObject("product");
            removePendingEscrow(reference);
            Bukkit.getScheduler().runTask(this, () -> player.sendMessage("§aĐã đưa sản phẩm lên cửa hàng: §e" +
                product.get("name").getAsString() + " §7(ID: " + product.get("id").getAsString() + ")."));
        });
        return true;
    }

    private boolean canFitCompletely(Player player, ItemStack item) {
        int remaining = item.getAmount();
        int maxStack = item.getMaxStackSize();
        for (ItemStack current : player.getInventory().getStorageContents()) {
            if (current == null || current.getType().isAir()) remaining -= maxStack;
            else if (current.isSimilar(item)) remaining -= Math.max(0, current.getMaxStackSize() - current.getAmount());
            if (remaining <= 0) return true;
        }
        return false;
    }

    private void performDelivery(Player shipper, JsonObject order, JsonObject config) {
        String id = order.get("id").getAsString();
        if (processedOrders.contains(id)) { shipper.sendMessage("§cĐơn đã được đánh dấu xử lý, không giao lại."); return; }
        if (!order.has("shipper") || order.get("shipper").isJsonNull() ||
                !order.get("shipper").getAsString().equalsIgnoreCase(shipper.getName())) {
            shipper.sendMessage("§cBạn chưa nhận đơn này."); return;
        }
        String recipientName = order.get("recipient").getAsString();
        Player recipient = Bukkit.getPlayerExact(recipientName);
        if (recipient == null) { shipper.sendMessage("§cNgười nhận phải online trong phiên bản đầu."); return; }
        String mode = order.get("mode").getAsString();
        if (mode.equals("direct")) {
            double max = getConfig().getDouble("delivery.direct-distance", 5.0);
            if (!recipient.getWorld().equals(shipper.getWorld()) || recipient.getLocation().distance(shipper.getLocation()) > max) {
                shipper.sendMessage("§cGiao trực tiếp yêu cầu người nhận cùng thế giới và cách tối đa " + max + " block."); return;
            }
        }
        JsonArray items = order.getAsJsonArray("items");
        if (items.size() != 1) { shipper.sendMessage("§cĐơn hiện chỉ hỗ trợ một stack vật phẩm; cần Owner kiểm tra."); return; }
        ItemStack item;
        try {
            String encoded = items.get(0).getAsJsonObject().get("base64").getAsString();
            item = ItemStack.deserializeBytes(Base64.getDecoder().decode(encoded));
        } catch (Exception ex) { shipper.sendMessage("§cDữ liệu vật phẩm không hợp lệ. Báo Owner kiểm tra đơn."); return; }
        if (!canFitCompletely(recipient, item)) { shipper.sendMessage("§cTúi đồ người nhận không đủ chỗ cho toàn bộ vật phẩm."); return; }
        if (economy == null) setupEconomy();
        if (economy == null) { shipper.sendMessage("§cVault Economy chưa sẵn sàng."); return; }
        double total = order.get("total").getAsDouble();
        if (!economy.has(recipient, total)) { shipper.sendMessage("§cNgười nhận không đủ xu. Cần " + (int) total + " xu."); return; }

        // Write the idempotency lock BEFORE charging. This deliberately favors
        // preventing duplicate delivery over automatic recovery after a crash:
        // a crash after this point may need Owner reconciliation, but cannot
        // charge the player and then forget that the order was processed.
        processedOrders.add(id);
        if (!saveProcessed()) {
            processedOrders.remove(id);
            processedStoreHealthy = false;
            shipper.sendMessage("§cKhông thể lưu khóa chống giao trùng. Đã hủy giao dịch trước khi thu phí.");
            return;
        }

        var withdraw = economy.withdrawPlayer(recipient, total);
        if (!withdraw.transactionSuccess()) {
            processedOrders.remove(id);
            if (!saveProcessed()) {
                processedStoreHealthy = false;
                getLogger().severe("Could not clear processed-order reservation after failed withdrawal for " + id + "; delivery is now locked.");
            }
            shipper.sendMessage("§cKhông thể thu phí giao hàng. Đơn chưa được giao.");
            return;
        }

        Map<Integer, ItemStack> leftovers = recipient.getInventory().addItem(item);
        if (!leftovers.isEmpty()) {
            getLogger().severe("Unexpected partial inventory insertion for delivery " + id + "; processed lock retained.");
            leftovers.values().forEach(left -> recipient.getWorld().dropItemNaturally(recipient.getLocation(), left));
            recipient.sendMessage("§eMột phần vật phẩm còn lại được thả cạnh bạn do túi đồ thay đổi trong lúc giao.");
        }
        int reward = config.get("shipperReward").getAsInt();
        if (reward > 0) {
            var rewardResult = economy.depositPlayer(shipper, reward);
            if (!rewardResult.transactionSuccess()) getLogger().severe("Shipper reward payout failed for order " + id + ": " + rewardResult.errorMessage);
        }
        JsonObject deliveredItem = items.get(0).getAsJsonObject();
        if (deliveredItem.has("storePrice") && deliveredItem.has("storeOwner")) {
            int storePrice = deliveredItem.get("storePrice").getAsInt();
            String storeOwner = deliveredItem.get("storeOwner").getAsString();
            if (storePrice > 0 && storeOwner.matches("[A-Za-z0-9_]{3,16}")) {
                var ownerPayout = economy.depositPlayer(Bukkit.getOfflinePlayer(storeOwner), storePrice);
                if (!ownerPayout.transactionSuccess()) getLogger().severe("Store owner payout failed for order " + id + " (owner " + storeOwner + "): " + ownerPayout.errorMessage);
            }
        }
        JsonObject body = new JsonObject();
        body.addProperty("shipper", shipper.getName());
        body.addProperty("status", mode.equals("direct") ? "awaiting_confirmation" : "delivered");
        shipper.sendMessage("§aĐã chuyển vật phẩm đơn #" + id + ". Đã thu " + (int) total + " xu.");
        recipient.sendMessage("§aBạn đã nhận vật phẩm từ đơn #" + id + ".");
        if (mode.equals("direct")) recipient.sendMessage("§eXác nhận nhận hàng: /giaohang xacnhan " + id);
        queueStatusSync(id, body);
        Bukkit.getScheduler().runTaskAsynchronously(this, this::retryPendingStatusSync);
    }

    @Override public List<String> onTabComplete(CommandSender sender, Command command, String alias, String[] args) {
        if (command.getName().equalsIgnoreCase("giaohang") && args.length == 2)
            return List.of("direct", "automatic").stream().filter(s -> s.startsWith(args[1].toLowerCase(Locale.ROOT))).toList();
        if (command.getName().equalsIgnoreCase("shipper") && args.length == 1)
            return List.of("help", "apply", "status", "queue", "nhan", "giao").stream().filter(s -> s.startsWith(args[0].toLowerCase(Locale.ROOT))).toList();
        if (command.getName().equalsIgnoreCase("shop") && args.length == 1)
            return List.of("help", "add").stream().filter(s -> s.startsWith(args[0].toLowerCase(Locale.ROOT))).toList();
        return Collections.emptyList();
    }
}

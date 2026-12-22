#include "aipap.h"

#include <algorithm>
#include <cstring>

#include "esphome/core/defines.h"
#include "esphome/core/hal.h"
#include "esphome/core/helpers.h"
#include "esphome/core/log.h"
#ifdef USE_MQTT
#include "esphome/components/mqtt/mqtt_client.h"
#endif

namespace esphome::aipap {

static const char *const TAG = "aipap";
static constexpr uint32_t TICK_MS = 100;

void AipapComponent::setup() {
  const uint32_t key = fnv1_hash("aipap");
#ifdef USE_HOST
  for (size_t i = 0; i < STATE_PIECES; i++)
    this->state_pref_[i] = global_preferences->make_preference<Piece>(key + i, true);
  static_assert(sizeof(EventRecord) <= 255, "an event must fit one host preference");
  const uint32_t events_key = key + STATE_PIECES;
#else
  this->state_pref_ = global_preferences->make_preference<State>(key, true);
  const uint32_t events_key = key + 1;
#endif
  for (size_t i = 0; i < EVENT_SLOTS; i++)
    this->event_pref_[i] = global_preferences->make_preference<EventRecord>(events_key + i, true);

  this->feeder_ = std::make_unique<Feeder>(*this, this->config_);
  this->feeder_->begin();

  this->dispense_sensor_->add_on_state_callback([this](bool on) {
    if (on)
      this->feeder_->on_pulse();
  });
  if (this->food_low_sensor_ != nullptr) {
    this->food_low_sensor_->add_on_state_callback([this](bool low) { this->feeder_->set_food_low(low); });
    // The sensor is set up earlier and may have reported already.
    if (this->food_low_sensor_->has_state())
      this->feeder_->set_food_low(this->food_low_sensor_->state);
  }

#ifdef USE_MQTT
  auto *client = mqtt::global_mqtt_client;
  client->set_birth_message({this->topic_("availability"), "online", 1, true});
  client->set_last_will({this->topic_("availability"), "offline", 1, true});
  client->set_shutdown_message({this->topic_("availability"), "offline", 1, true});
  client->subscribe(
      this->topic_("command"),
      [this](StringRef, StringRef payload) {
        this->feeder_->on_command(std::string(payload.c_str(), payload.size()));
      },
      1);
  client->subscribe(
      this->topic_("event/ack"),
      [this](StringRef, StringRef payload) {
        this->feeder_->on_event_ack(std::string(payload.c_str(), payload.size()));
      },
      1);
  client->set_on_connect([this](bool) { this->feeder_->on_connected(); });
  client->set_on_disconnect([this](mqtt::MQTTClientDisconnectReason) { this->feeder_->on_disconnected(); });
#endif
}

void AipapComponent::loop() {
  const uint32_t now = millis();
  if (now - this->last_tick_ < TICK_MS)
    return;
  this->last_tick_ = now;
#ifndef USE_MQTT
  // No broker: print what would be sent. Events wait for receive_event_ack().
  if (!this->announced_) {
    this->announced_ = true;
    this->feeder_->on_connected();
  }
#endif
  this->feeder_->tick();
}

void AipapComponent::dump_config() {
  ESP_LOGCONFIG(TAG,
                "AIPAP feeder:\n"
                "  Device id: %s\n"
                "  Grams per pulse: %u\n"
                "  Ceiling: %u g per portion, %u g per 24 h\n"
                "  Clock set: %s",
                this->config_.device_id.c_str(), this->step_g(), this->config_.ceiling_portion_g,
                this->config_.ceiling_daily_g, YESNO(this->wall_s() != 0));
}

uint64_t AipapComponent::mono_ms() { return millis_64(); }

int64_t AipapComponent::wall_s() {
  const ESPTime now = this->time_->utcnow();
  return now.is_valid() ? static_cast<int64_t>(now.timestamp) : 0;
}

void AipapComponent::publish(const char *suffix, const std::string &payload, bool retain) {
#ifdef USE_MQTT
  ESP_LOGD(TAG, "publish %s", suffix);
  mqtt::global_mqtt_client->publish(this->topic_(suffix), payload, 1, retain);
#else
  ESP_LOGI(TAG, "publish %s %s", suffix, payload.c_str());
#endif
}

bool AipapComponent::load_state(State &state) {
#ifdef USE_HOST
  auto *bytes = reinterpret_cast<uint8_t *>(&state);
  for (size_t i = 0; i < STATE_PIECES; i++) {
    Piece piece;
    if (!this->state_pref_[i].load(&piece))
      return false;
    std::memcpy(bytes + i * PIECE, piece.data, std::min(PIECE, sizeof(State) - i * PIECE));
  }
  return true;
#else
  // One preference: flash storage replaces it as a whole, never in part.
  return this->state_pref_.load(&state);
#endif
}

bool AipapComponent::save_state(const State &state) {
  bool saved = true;
#ifdef USE_HOST
  const auto *bytes = reinterpret_cast<const uint8_t *>(&state);
  for (size_t i = 0; i < STATE_PIECES; i++) {
    Piece piece{};
    std::memcpy(piece.data, bytes + i * PIECE, std::min(PIECE, sizeof(State) - i * PIECE));
    saved = this->state_pref_[i].save(&piece) && saved;
  }
#else
  saved = this->state_pref_.save(&state);
#endif
  // Write now, not at the next flash interval: a command id must survive a power cut.
  return global_preferences->sync() && saved;
}

bool AipapComponent::load_event(size_t slot, EventRecord &event) { return this->event_pref_[slot].load(&event); }

bool AipapComponent::save_event(size_t slot, const EventRecord &event) {
  const bool saved = this->event_pref_[slot].save(&event);
  return global_preferences->sync() && saved;
}

void AipapComponent::motor(bool on) {
  if (on)
    this->motor_->turn_on();
  else
    this->motor_->turn_off();
}

}  // namespace esphome::aipap

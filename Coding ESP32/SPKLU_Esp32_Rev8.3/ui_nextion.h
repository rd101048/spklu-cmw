#pragma once
// ===========================================================
//                 LAPISAN HMI NEXTION
//
//  Semua komunikasi dengan panel Nextion: parser frame/perintah masuk
//  (NxParser) dan seluruh penulisan tampilan (halaman monitor, halaman
//  channel, halaman settings).
//
//  Di-include dari SPKLU_Esp32_Rev8_2.ino setelah blok SESSION/BILLING
//  dan sebelum state machine, karena bergantung pada:
//    - fungsi  : sessionKWh(), tmrSec(), isChargeCompleteProtect(),
//                chEnabled(), chanMsgExpired(), getActivePage(),
//                uiUpdateMode() (dideklarasikan di depan, definisi di .ino)
//    - global  : ch[3], profiles[3][10], webMotorName[3], activePage,
//                chanMsgText/Color/Until[3], SerialNextion
//    - konstanta: PRICE_PER_KWH, MODBUS_FAIL_LIMIT, MOTOR_ACTIVE/INACTIVE_*
//
//  Bukan header mandiri: jangan di-include dari file lain.
// ===========================================================

// -----------------------------------------------------------
//                      NEXTION HELPERS
// -----------------------------------------------------------
void nxSendCmd(const String &cmd) {
  SerialNextion.print(cmd);
  SerialNextion.write(0xFF);
  SerialNextion.write(0xFF);
  SerialNextion.write(0xFF);
}

// Optional UI components (if you created them)
void uiMsg(const String& s, uint16_t color=0xAD97) {
  // if t_msg doesn't exist, Nextion will ignore (bkcmd=0 recommended)
  nxSendCmd("t_msg.txt=\"" + s + "\"");
  nxSendCmd("t_msg.pco=" + String(color));
}

// Show a short message on the active channel page (uses g_sum).
// This helps debugging interlocks like "STOP dulu" when user presses motor buttons.
void setChanMsg(uint8_t c, const String& s, uint16_t color=0xFCA0, uint32_t durMs=2500) {
  if (c >= 3) return;
  chanMsgText[c] = s;
  chanMsgColor[c] = color;
  chanMsgUntil[c] = millis() + durMs;
  if (activePage == (uint8_t)(c+1)) {
    nxSendCmd("g_sum.txt=\"" + s + "\"");
    nxSendCmd("g_sum.pco=" + String(color));
  }
}


// ===========================================================
//                 NEXTION INPUT PARSER (ROBUST)
//  - Handles Nextion return frames terminated by FF FF FF
//    (sendme 0x66, touch 0x65, ack 0x01/0x00, startup 0x00..)
//  - Handles ASCII commands ended with '\n'
// ===========================================================
struct NxParser {
  // ASCII command buffer
  String lineBuf;

  // Binary frame buffer (Nextion return data)
  bool inFrame = false;
  uint8_t fBuf[32];
  uint8_t fLen = 0;
  uint8_t ffCount = 0;

  void resetFrame(){ inFrame=false; fLen=0; ffCount=0; }

  void handleFrame() {
    if (fLen < 4) return; // minimal: <type> FF FF FF
    uint8_t type = fBuf[0];

    // strip last 3 FFs logically
    uint8_t payloadLen = (fLen >= 3) ? (uint8_t)(fLen - 3) : 0;

    // 0x66: sendme – current page
    if (type == 0x66 && payloadLen >= 2) {
      activePage = fBuf[1];
      return;
    }

    // 0x65: touch event (ignored here)
    // 0x00..0x1F: status/ack/error codes (ignored)
    // 0x70/0x71: get return string/number (ignored for now)
    (void)type;
  }

  bool hasLine(String &out) {
    out = "";

    while (SerialNextion.available()) {
      uint8_t b = SerialNextion.read();

      // If we're in a binary frame, accumulate until FF FF FF
      if (inFrame) {
        if (fLen < sizeof(fBuf)) fBuf[fLen++] = b;

        if (b == 0xFF) ffCount++; else ffCount = 0;

        if (ffCount >= 3) {
          // end of frame
          handleFrame();
          resetFrame();
        }
        continue;
      }

      // Start of binary frame?
      // IMPORTANT: do NOT treat '\r'/'\n' as binary, because those are our ASCII delimiters.
      const bool isAsciiDelimiter = (b == '\n' || b == '\r');
      const bool isKnownBinaryLead = (b == 0x65 || b == 0x66 || b == 0x67 || b == 0x68 || b == 0x70 || b == 0x71 || b == 0xFE || b == 0xFD);
      const bool isControl = (b < 0x20) && !isAsciiDelimiter;

      if (isKnownBinaryLead || isControl) {
        inFrame = true;
        fLen = 0;
        ffCount = 0;
        fBuf[fLen++] = b;
        continue;
      }

      // ASCII command handling
      char c = (char)b;
      if (c == '\n') {
        out = lineBuf;
        lineBuf = "";
        out.trim();
        if (out.length()) return true;
      } else if (c == '\r') {
        // ignore CR
      } else {
        lineBuf += c;
        if (lineBuf.length() > 220) lineBuf = "";
      }
    }

    return false;
  }
} nx;

// ===========================================================
//                      UI UPDATE (MINIMAL)
// ===========================================================
String fmt1(float v){ char b[24]; snprintf(b,sizeof(b),"%.1f",v); return String(b); }
String fmt2(float v){ char b[24]; snprintf(b,sizeof(b),"%.2f",v); return String(b); }

String prShort(uint16_t pr) {
  switch(pr){
    case 0:  return "OK";
    case 1:  return "OVP";
    case 2:  return "OCP";
    case 3:  return "OPP";
    case 4:  return "LVP";
    case 5:  return "OAH";
    case 6:  return "OHP";
    case 7:  return "OTP";
    case 8:  return "OEP";
    case 9:  return "OWH";
    case 10: return "ICP";
    case 11: return "ETP";
    case 13: return "CHG DONE";
    default: return "PR=" + String(pr);
  }
}

uint16_t stColor(uint8_t c) {
  if (!chEnabled(c)) return 0x7BEF; // gray
  if (ch[c].modbusFailCount >= MODBUS_FAIL_LIMIT) return 0xF9C6; // red-ish
  if (ch[c].r.protect == 0 || isChargeCompleteProtect(ch[c].r.protect)) return 0x362B; // green
  return 0xFCA0; // orange
}

void uiHighlightMotor(uint8_t motorIdx) {
  for (int i = 0; i < 10; i++) {
    nxSendCmd("b_m" + String(i) + ".bco="  + String(MOTOR_INACTIVE_BCO));
    nxSendCmd("b_m" + String(i) + ".pco="  + String(MOTOR_INACTIVE_PCO));
    nxSendCmd("b_m" + String(i) + ".bco2=" + String(MOTOR_INACTIVE_BCO));
  }

  nxSendCmd("b_m" + String(motorIdx) + ".bco="  + String(MOTOR_ACTIVE_BCO));
  nxSendCmd("b_m" + String(motorIdx) + ".pco="  + String(MOTOR_ACTIVE_PCO));
  nxSendCmd("b_m" + String(motorIdx) + ".bco2=" + String(MOTOR_ACTIVE_BCO));
}

// Label motor yang DITAMPILKAN untuk slot m di channel c.
// Override nama dari web (webMotorName) hanya berlaku untuk slot yang sedang
// dipilih, dan TIDAK berlaku saat halaman Settings teknisi terbuka — teknisi
// perlu melihat label asli NVS dari profil yang sedang di-adjust.
// Sumber kebenaran tunggal: sebelumnya aturan ini disalin di 3 tempat dan
// halaman channel lupa menerapkan override sama sekali.
static const String& motorLabel(uint8_t c, uint8_t m) {
  if (m == ch[c].motorIdx && !ch[c].settingOpen && webMotorName[c].length())
    return webMotorName[c];
  return profiles[c][m].label;
}

void uiSetMotorLabels(uint8_t c) {
  for(uint8_t i=0;i<10;i++){
    nxSendCmd("b_m"+String((int)i)+".txt=\""+motorLabel(c,i)+"\"");
    delay(1);
  }
}

void uiSetChannelDisabledCard(uint8_t idx) {
  // idx: 0..2, components: t1_, t2_, t3_
  // W2 FIX: snprintf menggantikan String concat
  char buf[32];
  const char* p = (idx==0) ? "t1_" : (idx==1) ? "t2_" : "t3_";
  snprintf(buf, sizeof(buf), "%smot.txt=\"-\"",      p); nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "%sst.txt=\"DISABLED\"", p); nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "%sst.pco=0x7BEF",       p); nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "%sv.txt=\"-\"",          p); nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "%si.txt=\"-\"",          p); nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "%sp.txt=\"-\"",          p); nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "%sset.txt=\"-\"",        p); nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "%skwh.txt=\"-\"",        p); nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "%srp.txt=\"-\"",         p); nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "%stm.txt=\"-\"",         p); nxSendCmd(buf);
}

void uiUpdateMonitor() {
  // W2 FIX: gunakan char buf + snprintf untuk menghindari fragmentasi heap
  // dari puluhan String sementara setiap 250ms
  char buf[80];

  for(int c=0;c<3;c++){
    if(!chEnabled(c)) { uiSetChannelDisabledCard(c); continue; }

    float kwh = sessionKWh(c);
    uint32_t rp = (uint32_t)lroundf(kwh * PRICE_PER_KWH);
    uint32_t sec = tmrSec(c);
    char tb[16]; snprintf(tb,sizeof(tb),"%02lu:%02lu:%02lu",
      (unsigned long)(sec/3600),(unsigned long)((sec%3600)/60),(unsigned long)(sec%60));

    const char* pref_s = (c==0) ? "t1_" : (c==1) ? "t2_" : "t3_";

    snprintf(buf, sizeof(buf), "%s%s", pref_s, "mot.txt=\"");
    nxSendCmd(String(buf) + motorLabel(c, ch[c].motorIdx) + "\"");

    String st;
    if (isChargeCompleteProtect(ch[c].r.protect)) {
      st = "OFF | Charging Complete";
    } else {
      st = (ch[c].r.onoff ? "ON" : "OFF");
      st += (ch[c].r.cvcc == 0 ? " | CV | " : " | CC | ");
      st += prShort(ch[c].r.protect);
    }

    snprintf(buf, sizeof(buf), "%sst.txt=\"", pref_s);
    nxSendCmd(String(buf) + st + "\"");
    snprintf(buf, sizeof(buf), "%sst.pco=%u", pref_s, stColor(c));
    nxSendCmd(buf);

    char vb[12], ib[12], pb[12], vsetb[12], isetb[12];
    snprintf(vb,    sizeof(vb),    "%.2fV",  ch[c].r.vout);
    snprintf(ib,    sizeof(ib),    "%.2fA",  ch[c].r.iout);
    snprintf(pb,    sizeof(pb),    "%.2fW",  ch[c].r.power);
    snprintf(vsetb, sizeof(vsetb), "%.2fV",  ch[c].r.vset);
    snprintf(isetb, sizeof(isetb), "%.2fA",  ch[c].r.iset);

    snprintf(buf, sizeof(buf), "%sv.txt=\"%s\"",   pref_s, vb);    nxSendCmd(buf);
    snprintf(buf, sizeof(buf), "%si.txt=\"%s\"",   pref_s, ib);    nxSendCmd(buf);
    snprintf(buf, sizeof(buf), "%sp.txt=\"%s\"",   pref_s, pb);    nxSendCmd(buf);
    snprintf(buf, sizeof(buf), "%sset.txt=\"SET %s / %s\"", pref_s, vsetb, isetb); nxSendCmd(buf);

    snprintf(buf, sizeof(buf), "%skwh.txt=\"%.3f kWh\"", pref_s, kwh); nxSendCmd(buf);
    snprintf(buf, sizeof(buf), "%srp.txt=\"Rp %lu\"",    pref_s, (unsigned long)rp); nxSendCmd(buf);
    snprintf(buf, sizeof(buf), "%stm.txt=\"%s\"",        pref_s, tb); nxSendCmd(buf);
  }
}

void uiUpdateChannel(uint8_t c) {
  // W2 FIX: semua UI update pakai char buf + snprintf, bukan String concatenation
  char buf[96];

  if (!chEnabled(c)) {
    snprintf(buf, sizeof(buf), "CH%u DISABLED", (unsigned)(c+1));
    uiMsg(buf, 0xFCA0);
    nxSendCmd("page page_welcome");
    return;
  }

  float kwh = sessionKWh(c);
  uint32_t rp = (uint32_t)lroundf(kwh * PRICE_PER_KWH);
  uint32_t sec = tmrSec(c);
  char tb[16]; snprintf(tb,sizeof(tb),"%02lu:%02lu:%02lu",
      (unsigned long)(sec/3600),(unsigned long)((sec%3600)/60),(unsigned long)(sec%60));

  snprintf(buf, sizeof(buf), "t_ch.txt=\"CH%u\"", (unsigned)(c+1)); nxSendCmd(buf);
  nxSendCmd("t_mot.txt=\"" + motorLabel(c, ch[c].motorIdx) + "\"");

  String st;
  if (isChargeCompleteProtect(ch[c].r.protect)) {
    st = "OFF | Charging Complete";
  } else {
    st = (ch[c].r.onoff ? "ON" : "OFF");
    st += (ch[c].r.cvcc == 0 ? " | CV | " : " | CC | ");
    st += prShort(ch[c].r.protect);
  }
  nxSendCmd("t_st.txt=\"" + st + "\"");
  snprintf(buf, sizeof(buf), "t_st.pco=%u", stColor(c)); nxSendCmd(buf);

  snprintf(buf, sizeof(buf), "t_v.txt=\"%.2fV\"",  ch[c].r.vout);  nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "t_i.txt=\"%.2fA\"",  ch[c].r.iout);  nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "t_p.txt=\"%.2fW\"",  ch[c].r.power); nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "t_set.txt=\"SET %.2fV / %.2fA\"", ch[c].r.vset, ch[c].r.iset); nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "t_uin.txt=\"UIN %.2fV\"", ch[c].r.uin); nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "t_tmp.txt=\"TIN %.1fC TEX %.1fC\"", ch[c].r.t_in, ch[c].r.t_ex); nxSendCmd(buf);
  nxSendCmd("t_pr.txt=\"PROTECT " + String(ch[c].r.protect) + " (" + prShort(ch[c].r.protect) + ")\"");

  snprintf(buf, sizeof(buf), "t_pay.txt=\"Rp %lu\"",   (unsigned long)rp); nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "t_kwh.txt=\"%.3f kWh\"", kwh);               nxSendCmd(buf);
  snprintf(buf, sizeof(buf), "t_tm.txt=\"%s\"",        tb);                nxSendCmd(buf);

  // optional summary line / transient messages
  // B2 FIX: gunakan chanMsgExpired() yang tahan millis() overflow
  if (!chanMsgExpired(c) && chanMsgText[c].length()) {
    nxSendCmd("g_sum.txt=\"" + chanMsgText[c] + "\"");
    nxSendCmd("g_sum.pco=" + String(chanMsgColor[c]));
  } else if (ch[c].state == DONE || ch[c].state == PAUSED) {
    uint32_t s = ch[c].done_sec;
    char dtb[16];
    snprintf(dtb,sizeof(dtb),"%02lu:%02lu:%02lu",
             (unsigned long)(s/3600),(unsigned long)((s%3600)/60),(unsigned long)(s%60));

    String sumText;
    if (ch[c].state == PAUSED) {
      if (isChargeCompleteProtect(ch[c].r.protect)) {
        sumText = "Charging Complete | Last Session | " + String(ch[c].done_kWh,3) +
                  " kWh | Rp " + String(ch[c].done_rp) +
                  " | " + String(dtb);
      } else {
        sumText = "Paused | Last Session | " + String(ch[c].done_kWh,3) +
                  " kWh | Rp " + String(ch[c].done_rp) +
                  " | " + String(dtb);
      }
    } else {
      sumText = "Done: " + String(ch[c].done_kWh,3) +
                " kWh | Rp " + String(ch[c].done_rp) +
                " | " + String(dtb);
    }

    nxSendCmd("g_sum.txt=\"" + sumText + "\"");
    nxSendCmd("g_sum.pco=0x362B");
  }


}


// ===========================================================
//                  SETTINGS PAGE UI HELPERS
//  Expected components on each setting_CHn page (recommended):
//   - t_sch (optional): header text
//   - t_motor: motor label (e.g. "M3 Vario")
//   - t_vset, t_iset, t_lvp, t_ocp, t_otp: value texts
//   - t_msg: status text (shared with uiMsg())
//   - optional motor buttons b_m0..b_m9 for direct selection
// ===========================================================
void goToChannelPage(uint8_t c){
  // expects page names: p1_ch1 / p2_ch2 / p3_ch3
  nxSendCmd("page p"+String(c+1)+"_ch"+String(c+1));
}

void uiUpdateSetting(uint8_t c){
  if (!chEnabled(c)) return;

  uint8_t m = ch[c].editMotorIdx;
  const auto &p = ch[c].editProfile;

  nxSendCmd("t_sch.txt=\"SETTING CH"+String(c+1)+"\""); // optional
  nxSendCmd("t_motor.txt=\"M"+String(m)+" "+profiles[c][m].label+"\"");
  nxSendCmd("t_vset.txt=\""+fmt2(p.vset_V)+" V\"");
  nxSendCmd("t_iset.txt=\""+fmt2(p.iset_A)+" A\"");
  nxSendCmd("t_lvp.txt=\""+fmt2(p.lvp_V)+" V\"");
  nxSendCmd("t_ocp.txt=\""+fmt2(p.ocp_A)+" A\"");
  nxSendCmd("t_otp.txt=\""+String(p.otp_C)+" C\"");
}

void uiEnterPage(uint8_t page) {
  uiUpdateMode(); // selalu refresh indikator mode di header HMI
  if (page == 0) {
    uiUpdateMonitor();
  } else if (page >= 1 && page <= 3) {
    uint8_t c = page - 1;
    if (!chEnabled(c)) {
      uiMsg("CH"+String(c+1)+" DISABLED", 0xFCA0);
      nxSendCmd("page p0_mon");
      return;
    }
    uiSetMotorLabels(c);
    uiHighlightMotor(ch[c].motorIdx);
    uiUpdateChannel(c);
  }
}

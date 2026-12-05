package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/pion/rtcp"
	"github.com/pion/webrtc/v4"
	"lan-screen-sharing/internal/protocol"
	roomsignal "lan-screen-sharing/internal/signal"
)

type counts struct {
	packets, bytes, frames uint64
	codec                  string
}
type receiverStats struct {
	sync.Mutex
	video, audio counts
}

func (s *receiverStats) packet(video bool, codec string, size int, marker bool) {
	s.Lock()
	defer s.Unlock()
	dst := &s.audio
	if video {
		dst = &s.video
		if marker {
			dst.frames++
		}
	}
	dst.codec = codec
	dst.packets++
	dst.bytes += uint64(size)
}
func (s *receiverStats) interval(seconds float64) map[string]any {
	s.Lock()
	defer s.Unlock()
	v, a := s.video, s.audio
	s.video, s.audio = counts{codec: v.codec}, counts{codec: a.codec}
	return map[string]any{"event": "stats", "time": time.Now().UTC(), "videoPackets": v.packets, "audioPackets": a.packets, "videoMbps": float64(v.bytes) * 8 / 1e6 / seconds, "audioMbps": float64(a.bytes) * 8 / 1e6 / seconds, "videoFPS": float64(v.frames) / seconds, "videoCodec": v.codec, "audioCodec": a.codec}
}

func screenOffer(ctx context.Context, stats *receiverStats) (*webrtc.PeerConnection, error) {
	settings := webrtc.SettingEngine{}
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	engine := &webrtc.MediaEngine{}
	if err := engine.RegisterDefaultCodecs(); err != nil {
		return nil, err
	}
	// Match the additional constrained-high H.264 profile offered by the product.
	if err := engine.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000, SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c1f", RTCPFeedback: []webrtc.RTCPFeedback{{Type: "nack"}, {Type: "nack", Parameter: "pli"}}}, PayloadType: 114}, webrtc.RTPCodecTypeVideo); err != nil {
		return nil, err
	}
	pc, err := webrtc.NewAPI(webrtc.WithMediaEngine(engine), webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return nil, err
	}
	pc.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		video := track.Kind() == webrtc.RTPCodecTypeVideo
		if video {
			_ = pc.WriteRTCP([]rtcp.Packet{&rtcp.PictureLossIndication{MediaSSRC: uint32(track.SSRC())}})
		}
		codec := track.Codec().MimeType
		for {
			packet, _, err := track.ReadRTP()
			if err != nil {
				return
			}
			stats.packet(video, codec, packet.MarshalSize(), packet.Marker)
		}
	})
	for _, kind := range []webrtc.RTPCodecType{webrtc.RTPCodecTypeVideo, webrtc.RTPCodecTypeAudio} {
		_, err = pc.AddTransceiverFromKind(kind, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly})
		if err != nil {
			pc.Close()
			return nil, err
		}
	}
	offer, err := pc.CreateOffer(nil)
	done := webrtc.GatheringCompletePromise(pc)
	if err == nil {
		err = pc.SetLocalDescription(offer)
	}
	if err == nil {
		select {
		case <-done:
			return pc, nil
		case <-ctx.Done():
			err = ctx.Err()
		case <-time.After(10 * time.Second):
			err = errors.New("ICE gather timed out")
		}
	}
	pc.Close()
	return nil, err
}

func run(ctx context.Context, host, code string) error {
	addr, err := netip.ParseAddrPort(host)
	if err != nil || !addr.Addr().Is4() || !addr.Addr().IsPrivate() || addr.Port() == 0 || code == "" {
		return errors.New("use -host <private LAN IPv4:port> and -room <room code> from the invitation")
	}
	conn, _, err := websocket.Dial(ctx, "ws://"+host+"/signal/v1", &websocket.DialOptions{Subprotocols: []string{roomsignal.LANSubprotocol}, HTTPClient: &http.Client{Transport: &http.Transport{}, Timeout: 10 * time.Second}})
	if err != nil {
		return err
	}
	defer conn.CloseNow()
	if conn.Subprotocol() != roomsignal.LANSubprotocol {
		return errors.New("incompatible room protocol")
	}
	conn.SetReadLimit(protocol.MaxMessageBytes)
	var roomID string
	send := func(c context.Context, kind string, payload any) error {
		raw, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		return wsjson.Write(c, conn, protocol.Envelope{V: 1, Type: kind, RoomID: roomID, RequestID: fmt.Sprint(time.Now().UnixNano()), Payload: raw})
	}
	if err = send(ctx, "signal.join", protocol.SignalJoinPayload{RoomCode: code, Profile: protocol.Profile{Nickname: "Latency Lab", AvatarColor: "teal"}}); err != nil {
		return err
	}
	var joined protocol.Envelope
	if err = wsjson.Read(ctx, conn, &joined); err != nil {
		return err
	}
	if joined.Type != "room.joined" {
		return fmt.Errorf("join: %s %s", joined.Type, joined.Payload)
	}
	roomID = joined.RoomID
	defer func() {
		leave, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = send(leave, "signal.leave", struct{}{})
		_ = conn.Close(websocket.StatusNormalClosure, "done")
	}()
	enc := json.NewEncoder(os.Stdout)
	if err = enc.Encode(map[string]string{"event": "joined", "peerId": joined.PeerID}); err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var stats receiverStats
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		last := time.Now()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				if err := enc.Encode(stats.interval(now.Sub(last).Seconds())); err != nil {
					cancel()
					return
				}
				last = now
			}
		}
	}()
	var pc *webrtc.PeerConnection
	defer func() {
		if pc != nil {
			pc.Close()
		}
	}()
	var epoch, peer string
	for {
		var msg protocol.Envelope
		if err = wsjson.Read(ctx, conn, &msg); err != nil {
			return err
		}
		switch msg.Type {
		case "error", "room.ended":
			return fmt.Errorf("%s %s", msg.Type, msg.Payload)
		case "screen.ready":
			var p protocol.ScreenReadyPayload
			if err = json.Unmarshal(msg.Payload, &p); err != nil {
				return err
			}
			if epoch == p.Epoch && peer == p.FromPeerID {
				continue
			}
			if pc != nil {
				pc.Close()
			}
			pc, err = screenOffer(ctx, &stats)
			if err != nil {
				return err
			}
			epoch, peer = p.Epoch, p.FromPeerID
			desc := pc.LocalDescription()
			if err = send(ctx, "screen.description", protocol.ScreenDescriptionPayload{ToPeerID: peer, Epoch: epoch, Description: protocol.Description{Type: "offer", SDP: desc.SDP}}); err != nil {
				return err
			}
		case "screen.description":
			var p protocol.ScreenDescriptionPayload
			if err = json.Unmarshal(msg.Payload, &p); err != nil {
				return err
			}
			if pc != nil && p.FromPeerID == peer && p.Epoch == epoch && p.Description.Type == "answer" {
				if err = pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: p.Description.SDP}); err != nil {
					return err
				}
			}
		}
	}
}
func main() {
	host := flag.String("host", "", "LAN IPv4:port from invitation")
	code := flag.String("room", "", "room code")
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if err := run(ctx, *host, *code); err != nil && ctx.Err() == nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

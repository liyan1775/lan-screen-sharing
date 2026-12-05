package main

import (
	"context"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
	"strings"
	"testing"
	"time"
)

func TestReceiveOnlyScreenOffer(t *testing.T) {
	pc, err := screenOffer(context.Background(), &receiverStats{})
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	sdp := pc.LocalDescription().SDP
	if strings.Count(sdp, "a=recvonly") != 2 || !strings.Contains(sdp, "profile-level-id=640c1f") || !strings.Contains(sdp, "candidate:") {
		t.Fatal("incomplete receive-only offer")
	}
}
func TestRTPInterval(t *testing.T) {
	var s receiverStats
	s.packet(true, "video/H264", 100, false)
	s.packet(true, "video/H264", 150, true)
	s.packet(false, "audio/opus", 50, true)
	r := s.interval(2)
	if r["videoPackets"] != uint64(2) || r["videoMbps"] != 0.001 || r["videoFPS"] != 0.5 || r["audioPackets"] != uint64(1) {
		t.Fatal(r)
	}
	r = s.interval(1)
	if r["videoPackets"] != uint64(0) || r["videoFPS"] != 0.0 {
		t.Fatal(r)
	}
}

// This is a packet-level interoperability test. No pixels, capture session,
// decoder, or latency measurement are involved.
func TestReceivesRTPWithoutDecoding(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var stats receiverStats
	view, err := screenOffer(ctx, &stats)
	if err != nil {
		t.Fatal(err)
	}
	defer view.Close()
	settings := webrtc.SettingEngine{}
	settings.SetIncludeLoopbackCandidate(true)
	source, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	track, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8}, "screenVideo", "screen")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = source.AddTrack(track); err != nil {
		t.Fatal(err)
	}
	if err = source.SetRemoteDescription(*view.LocalDescription()); err != nil {
		t.Fatal(err)
	}
	ans, err := source.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	done := webrtc.GatheringCompletePromise(source)
	if err = source.SetLocalDescription(ans); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if err = view.SetRemoteDescription(*source.LocalDescription()); err != nil {
		t.Fatal(err)
	}
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	var seq uint16
	for {
		select {
		case <-ctx.Done():
			t.Fatal("no RTP received")
		case <-ticker.C:
			seq++
			err = track.WriteRTP(&rtp.Packet{Header: rtp.Header{Version: 2, Marker: true, SequenceNumber: seq, Timestamp: uint32(seq) * 1800}, Payload: []byte{1, 2, 3}})
			if err != nil {
				t.Fatal(err)
			}
			r := stats.interval(1)
			if r["videoPackets"].(uint64) > 0 && r["videoCodec"] == webrtc.MimeTypeVP8 {
				return
			}
		}
	}
}

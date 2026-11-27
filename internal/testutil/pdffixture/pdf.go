// Package pdffixture generates synthetic PDFs for tests.
package pdffixture

import (
	"bytes"
	"crypto/md5"
	"crypto/rc4"
	"encoding/binary"
	"fmt"
	"testing"
)

func Blank(pages int) []byte {
	return document(pages, "", "")
}

func Encrypted(t testing.TB, password string) []byte {
	t.Helper()
	pad := []byte{
		0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
		0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
	}
	id := md5.Sum([]byte("synthetic PDF fixture"))
	ownerKey := md5.Sum(append([]byte("fixture owner"), pad...)[:32])
	user := append([]byte(password), pad...)[:32]
	cipher, err := rc4.NewCipher(ownerKey[:5])
	if err != nil {
		t.Fatal(err)
	}
	o := make([]byte, 32)
	cipher.XORKeyStream(o, user)
	material := append(bytes.Clone(user), o...)
	material = binary.LittleEndian.AppendUint32(material, 0xfffffffc)
	key := md5.Sum(append(material, id[:]...))
	cipher, err = rc4.NewCipher(key[:5])
	if err != nil {
		t.Fatal(err)
	}
	u := make([]byte, 32)
	cipher.XORKeyStream(u, pad)
	encrypt := fmt.Sprintf("<< /Filter /Standard /V 1 /R 2 /O <%x> /U <%x> /P -4 >>", o, u)
	trailer := fmt.Sprintf("/Encrypt 4 0 R /ID [<%x> <%x>]", id, id)
	return document(1, encrypt, trailer)
}

func document(pages int, encrypt, trailer string) []byte {
	var pdf, kids bytes.Buffer
	pdf.WriteString("%PDF-1.4\n")
	var offsets []int
	add := func(format string, args ...any) {
		offsets = append(offsets, pdf.Len())
		fmt.Fprintf(&pdf, "%d 0 obj\n", len(offsets))
		fmt.Fprintf(&pdf, format, args...)
		pdf.WriteString("\nendobj\n")
	}
	for i := range pages {
		fmt.Fprintf(&kids, "%d 0 R ", i+3)
	}
	add("<< /Type /Catalog /Pages 2 0 R >>")
	add("<< /Type /Pages /Kids [%s] /Count %d /MediaBox [0 0 200 300] >>", &kids, pages)
	for range pages {
		add("<< /Type /Page /Parent 2 0 R >>")
	}
	if encrypt != "" {
		add("%s", encrypt)
	}
	xref := pdf.Len()
	fmt.Fprintf(&pdf, "xref\n0 %d\n0000000000 65535 f \n", len(offsets)+1)
	for _, offset := range offsets {
		fmt.Fprintf(&pdf, "%010d 00000 n \n", offset)
	}
	fmt.Fprintf(&pdf, "trailer\n<< /Size %d /Root 1 0 R %s >>\nstartxref\n%d\n%%%%EOF\n", len(offsets)+1, trailer, xref)
	return pdf.Bytes()
}

#!/usr/bin/env bash
# Read-only regional inventory using the operator's existing authorized profile.
set -euo pipefail
if [[ $# != 2 || ! "$2" =~ ^i-[a-f0-9]{17}$ ]]; then
    echo 'Usage: bash deploy/aws/inspect-singapore.sh APPROVED_PROFILE INSTANCE_ID' >&2
    exit 2
fi
instance="$2"
cli=(aws --profile "$1" --region ap-southeast-1 --no-cli-pager --output json)
echo 'Singapore instance inventory'
# Stop on authorization denial. Do not retry under a different identity implicitly.
record=$("${cli[@]}" ec2 describe-instances --instance-ids "$instance" \
    --query 'Reservations[].Instances[].{Id:InstanceId,Type:InstanceType,State:State.Name,AZ:Placement.AvailabilityZone,Image:ImageId,Architecture:Architecture,Platform:PlatformDetails,VPC:VpcId,Subnet:SubnetId,PublicIPv4:PublicIpAddress,IPv6:NetworkInterfaces[].Ipv6Addresses[].Ipv6Address,Groups:SecurityGroups[].GroupId,Volumes:BlockDeviceMappings[].Ebs.VolumeId,MetadataTokens:MetadataOptions.HttpTokens}')
printf '%s\n' "$record"
ids() {
    python3 -c 'import json,sys; rows=json.load(sys.stdin); assert len(rows)==1; print(*rows[0][sys.argv[1]], sep="\n")' "$1" <<< "$record"
}
groups=$(ids Groups)
volumes=$(ids Volumes)
if [[ -n "$groups" ]]; then
    mapfile -t group_ids <<< "$groups"
    "${cli[@]}" ec2 describe-security-groups --group-ids "${group_ids[@]}" \
        --query 'SecurityGroups[].{GroupId:GroupId,Ingress:IpPermissions,Egress:IpPermissions}'
fi
if [[ -n "$volumes" ]]; then
    mapfile -t volume_ids <<< "$volumes"
    "${cli[@]}" ec2 describe-volumes --volume-ids "${volume_ids[@]}" \
        --query 'Volumes[].{Id:VolumeId,Type:VolumeType,GiB:Size,Encrypted:Encrypted,Iops:Iops,Throughput:Throughput}'
fi
instance_type=$(python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["Type"])' <<< "$record")
case "$instance_type" in
    t2.*|t3.*|t3a.*|t4g.*)
        "${cli[@]}" ec2 describe-instance-credit-specifications --instance-ids "$instance"
        ;;
esac
"${cli[@]}" ssm describe-instance-information --filters "Key=InstanceIds,Values=$instance" \
    --query 'InstanceInformationList[].{Id:InstanceId,OS:PlatformName,Version:PlatformVersion,Agent:AgentVersion,Ping:PingStatus}'
